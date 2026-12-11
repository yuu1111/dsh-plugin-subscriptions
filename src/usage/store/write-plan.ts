import { pruneModels, zeroModels } from "../schema-sums.js";
import type { WindowUsageEntry } from "../windows/window-types.js";
import {
	aggregateDelta,
	mergeAggregates,
	withSums,
} from "./aggregate-merge.js";
import type { Aggregate, WriteInput, WritePlan } from "./store-types.js";

/**
 * メモリ上のエントリと閉じ待ちのエントリを、書き出す内容へ振り分ける
 *
 * @param input - このプロセスの見方とディスク上の状態
 * @returns 開いたままにするエントリと、閉じて書くエントリ
 */
export function planWrite(input: WriteInput): WritePlan {
	const plan: WritePlan = { open: new Map(), closed: [] };
	const { inMemory, closing, cutoff, baseline, transfers } = input;
	const deltaOf = (entry: WindowUsageEntry): Aggregate =>
		mergeAggregates(
			aggregateDelta(entry, baseline.get(entry.id)),
			transfers.get(entry.id),
		);
	for (const entry of inMemory) {
		if (entry.countedFrom >= cutoff) {
			planInMemoryEntry(plan, input, entry, deltaOf(entry));
		}
	}
	for (const entry of closing) {
		if (entry.countedFrom >= cutoff) {
			plan.closed.push({ entry, delta: deltaOf(entry) });
		}
	}
	planFileOnlyEntries(plan, input);
	return plan;
}

/**
 * メモリ上のエントリ 1 つを、開いたまま書くか閉じて書くかに振り分ける
 *
 * @param plan - 振り分け先
 * @param input - このプロセスの見方とディスク上の状態
 * @param entry - 振り分けるエントリ
 * @param delta - 未保存の増分
 */
function planInMemoryEntry(
	plan: WritePlan,
	input: WriteInput,
	entry: WindowUsageEntry,
	delta: Aggregate,
): void {
	if (input.closedElsewhere.has(entry.id)) {
		plan.closed.push({ entry, delta, intoExisting: true });
		return;
	}
	const gone = !input.stored.has(entry.id) && input.baseline.has(entry.id);
	// Gone with no closed line (a corrupt file moved aside): write this process's whole view.
	if (gone) {
		plan.open.set(
			entry.id,
			withSums(entry, entry, input.transfers.get(entry.id) ?? { models: {} }),
		);
		return;
	}
	plan.open.set(entry.id, withSums(entry, input.stored.get(entry.id), delta));
}

/**
 * ディスクにだけあるエントリのうち、書き戻すものを振り分ける
 *
 * @param plan - 振り分け先
 * @param input - このプロセスの見方とディスク上の状態
 */
function planFileOnlyEntries(plan: WritePlan, input: WriteInput): void {
	const mine = new Set(
		[...input.inMemory, ...input.closing].map((entry) => entry.id),
	);
	for (const entry of input.fileEntries) {
		if (
			mine.has(entry.id) ||
			input.stale.has(entry.id) ||
			entry.countedFrom < input.cutoff
		) {
			continue;
		}
		const kept = keptFileEntry(
			entry,
			input.baseline.get(entry.id),
			input.transfers,
		);
		if (kept !== undefined) {
			plan.open.set(entry.id, kept);
		}
	}
}

/**
 * ディスクにだけ残っているエントリを、書き戻す内容にする
 *
 * @param entry - ディスク上のエントリ
 * @param share - このプロセスが保存済みの取り分
 * @param transfers - エントリへ振り替える保持分の合計
 * @returns 書き戻すエントリ(残すものが無ければ undefined)
 */
function keptFileEntry(
	entry: WindowUsageEntry,
	share: Aggregate | undefined,
	transfers: ReadonlyMap<string, Aggregate>,
): WindowUsageEntry | undefined {
	if (share === undefined) {
		return withSums(entry, entry, transfers.get(entry.id) ?? { models: {} });
	}
	// Saved earlier and no longer held: the pending Window 0, whose
	// counts moved into per-kind Window 0 copies. Without taking
	// this process's share out, those counts would be stored twice.
	const left = aggregateDelta(entry, share);
	if (zeroModels(left.models)) {
		return undefined;
	}
	return { ...entry, ...left, models: pruneModels(left.models) };
}

import { parseJsonText } from "../core/json-text.js";
import type { TrackedProvider } from "./constants.js";
import { sanitizeEntry } from "./schema-sanitize.js";
import type {
	AccountState,
	EntryKind,
	WindowUsageEntry,
} from "./window-types.js";

/**
 * One line of a closed file, parsed when it is a valid entry; other lines are kept verbatim.
 */
export interface ClosedLine {
	text: string;
	entry?: WindowUsageEntry;
	// 1-based line number in the file as read; absent on a line this process built.
	line?: number;
}

/**
 * The non-blank lines of a closed file, each with its line number: parsed and
 * allowlisted when it is a valid entry, kept verbatim with no
 * `entry` otherwise.
 *
 * @param provider - 追跡対象のプロバイダー
 * @param text - 閉じたファイルの全文
 * @returns 行番号つきの行の一覧
 */
export function parseClosed(
	provider: TrackedProvider,
	text: string,
): ClosedLine[] {
	return text.split("\n").flatMap((line, index) => {
		if (line.trim() === "") {
			return [];
		}
		try {
			const entry = sanitizeEntry(provider, parseJsonText(line));
			return [
				entry === undefined
					? { text: line, line: index + 1 }
					: { text: line, entry, line: index + 1 },
			];
		} catch {
			return [{ text: line, line: index + 1 }];
		}
	});
}

/**
 * 復元できるエントリを指さない参照を、アカウントの状態から取り除く
 *
 * @param accounts - 復元するアカウントの状態(参照の除去で書き換える)
 * @param entries - 復元できる開いたエントリ
 * @returns 参照されているエントリの ID
 */
export function dropUnreferenced(
	accounts: AccountState[],
	entries: ReadonlyMap<string, WindowUsageEntry>,
): Set<string> {
	const referred = new Set<string>();
	const refer = (id: string): boolean => {
		if (!entries.has(id)) {
			return false;
		}
		referred.add(id);
		return true;
	};
	for (const account of accounts) {
		if (account.pending !== undefined && !refer(account.pending)) {
			delete account.pending;
		}
		for (const series of account.series) {
			if (series.open !== undefined && !refer(series.open)) {
				delete series.open;
			}
			if (series.window0 !== undefined && !refer(series.window0)) {
				delete series.window0;
			}
		}
	}
	return referred;
}

/**
 * 保存済みの行のうち、種別が変わったものを書き換える
 *
 * @param lines - 閉じたファイルの行
 * @param reclassified - 種別が変わったエントリの ID と新しい種別
 * @returns 1 行でも書き換えたなら true
 */
export function reclassifyLines(
	lines: ClosedLine[],
	reclassified: ReadonlyMap<string, EntryKind>,
): boolean {
	let changed = false;
	for (const line of lines) {
		const kind =
			line.entry === undefined ? undefined : reclassified.get(line.entry.id);
		if (
			line.entry === undefined ||
			kind === undefined ||
			line.entry.kind === kind
		) {
			continue;
		}
		line.entry = { ...line.entry, kind };
		line.text = JSON.stringify(line.entry);
		changed = true;
	}
	return changed;
}

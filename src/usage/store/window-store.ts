/**
 * 使用量のウィンドウストアは、このプロセスの {@link WindowTracker} を管理する
 * スナップショット、リクエスト終了、クレジット引き換えをフックからトラッカーに渡し、
 * リクエストの処理とは別にエントリを保存する
 *
 * 処理の概要：
 * - フックは同期的に動作し、I/O は行わない
 * イベントの処理ではメモリ上の
 *   トラッカーを更新し、保存タイマーを設定するだけ
 * - 保存は、最初の未保存の変更から一定時間が経過したとき、ウィンドウが閉じた直後、
 *   または終了時に行う
 *
 * 同じプロセス内では保存を 1 件ずつ実行する
 * - 保存ではプロバイダーごとのロックファイルを取得し、読み込み・統合・書き込みを行う
 *   このプロセスの *未保存の増分*（前回の保存確定以降のカウント）をファイル内のエントリに
 *   加えるため、同じ DSH ホームを共有する 2 つのプロセスで互いの保存済みの合計を失うことはない
 * - 閉じたエントリを年ごとのファイルに追記してから、`open.json` を書き換える
 *   その途中で異常終了すると同じ ID が両方に残るが、読み込み時は閉じた方を採用する
 */

import { errorMessage } from "../../core/http.js";
import type { RequestEnd } from "../../core/request-end.js";
import type { ProviderUsage } from "../../core/usage-types.js";
import {
	type TrackedProvider,
	USAGE_SHUTDOWN_LOCK_WAITS,
} from "../constants.js";
import { requestCounts, servedModel } from "../tracking/request-counts.js";
import { emptyCounts, validCounts } from "../windows/token-counts.js";
import { isTrackedProvider } from "../windows/window-classify.js";
import type { WindowTracker } from "../windows/window-tracker.js";
import { StoreClear } from "./store-clear.js";
import { finishesWithin } from "./store-util.js";

/**
 * プロバイダーごとの使用量ウィンドウを日次ファイルに記録するストア
 */
export class WindowStore extends StoreClear {
	// The snapshot hook: one completed usage fetch.
	observe(
		provider: string,
		account: string,
		snapshot: ProviderUsage,
		observedAt: number,
	): void {
		if (!isTrackedProvider(provider)) {
			return;
		}
		this.event((tracker) => {
			if (
				this.changes(provider, () => {
					tracker.observe(provider, account, snapshot, observedAt);
				})
			) {
				this.markDirty(provider);
			}
		});
	}

	// The request-end hook: synchronous, no I/O, never throws.
	recordRequest(end: RequestEnd): void {
		try {
			const provider = end.provider;
			if (!isTrackedProvider(provider)) {
				return;
			}
			const counts = requestCounts(end.chunk);
			const model = servedModel(end.model);
			this.event((tracker) => {
				tracker.add(provider, end.account, model, end.finishedAt, counts);
				// An empty or rejected chunk changes nothing; a held count
				// returns no id but still changes what must be saved.
				if (!emptyCounts(counts) && validCounts(counts)) {
					this.markDirty(provider);
				}
			});
		} catch (error) {
			this.warn(`usage tracking failed for a request: ${errorMessage(error)}`);
		}
	}

	// The redemption hook: a credit redeemed through the plugin at `at`.
	redeem(provider: string, account: string, at: number): void {
		if (!isTrackedProvider(provider)) {
			return;
		}
		this.event((tracker) => {
			if (
				this.changes(provider, () => {
					tracker.redeem(provider, account, at);
				})
			) {
				this.markDirty(provider);
			}
		});
	}

	// Save every provider with unsaved changes now, ignoring the delay; never rejects.
	flush(): Promise<void> {
		return this.enqueue(() => this.saveDirty(0));
	}

	// Resolves when no save is running or queued.
	async settled(): Promise<void> {
		await this.ready;
		for (let queue = this.queue; ; queue = this.queue) {
			await queue;
			if (queue === this.queue) {
				return;
			}
		}
	}

	// Clear one provider's stored usage: the `clearedAt` cut-off
	// is written first, then this process forgets the provider, then its
	// files are purged under its lock. Earlier failed purges of any provider
	// are retried too.
	// @throws when the cut-off cannot be written or the provider's purge fails;
	//   a written cut-off still holds for readers, and the purge is retried.
	clearProvider(provider: string): Promise<void> {
		if (!isTrackedProvider(provider)) {
			return Promise.resolve();
		}
		let failure: unknown;
		const done = this.enqueue(async () => {
			try {
				await this.clear(provider);
			} catch (error) {
				failure = error;
			}
		});
		return done.then(() => {
			if (failure !== undefined) {
				throw failure;
			}
		});
	}

	// Stop the timers and save what is pending without waiting for the delay
	// (within a bounded wait). A held lock is waited for up to the staleness limit; if
	// the sums still cannot be written, or a running save hangs that long,
	// they are dropped with a warning. Later events are ignored.
	dispose(): Promise<void> {
		this.disposing ??= this.shutdown();
		return this.disposing;
	}

	protected async shutdown(): Promise<void> {
		clearInterval(this.advanceTimer);
		this.cancelSaveTimer();
		await this.ready;
		if (this.live === undefined) {
			return;
		}
		let failed: TrackedProvider[] = [];
		// Through the queue, so no other save of this process runs beside it.
		// A held lock is waited for inside; the bound also covers a
		// running save that hangs: a lock wait, plus a save's own time.
		const saved = this.enqueue(async () => {
			failed = await this.saveDirty(this.lockWaitMs());
		});
		const finished = await finishesWithin(
			saved,
			USAGE_SHUTDOWN_LOCK_WAITS * this.lockWaitMs(),
		);
		this.live = undefined;
		if (!finished) {
			this.warn(
				"usage save at shutdown timed out; unsaved usage counts were dropped",
			);
		} else if (failed.length > 0) {
			this.warn(
				`usage counts for ${failed.join(", ")} could not be saved at shutdown and were dropped`,
			);
		}
	}

	// Run `apply` against the tracker now, or once loaded. An event is judged
	// when it arrives: one that arrived before dispose is applied even when
	// the load finishes after dispose was called (shutdown awaits `ready`,
	// which runs the queue before its final save); one that
	// arrives after dispose is ignored.
	protected event(apply: (tracker: WindowTracker) => void): void {
		if (this.disposing !== undefined) {
			return;
		}
		const run = (): void => {
			const tracker = this.live;
			if (tracker === undefined) {
				return;
			}
			try {
				apply(tracker);
			} catch (error) {
				this.warn(`usage window tracking failed: ${errorMessage(error)}`);
			}
		};
		if (!this.loaded) {
			this.early.push(run);
		} else {
			run();
		}
	}

	// Timer-driven advance: windows whose reset passed with no traffic close.
	protected advance(): void {
		this.event((tracker) => {
			for (const provider of this.changedProviders(() => {
				tracker.advance(this.now());
			})) {
				this.markDirty(provider);
			}
		});
	}

	// Whether `work` changed what would be saved for `provider` (any provider when undefined).
	protected changes(
		provider: TrackedProvider | undefined,
		work: () => void,
	): boolean {
		const changed = this.changedProviders(work);
		return provider === undefined
			? changed.length > 0
			: changed.includes(provider);
	}

	// the delay counts from the first unsaved change, so later changes do not re-arm it.
	protected markDirty(provider: TrackedProvider): void {
		this.dirty.add(provider);
		this.armSave();
	}

	protected armSave(): void {
		if (this.saveTimer !== undefined || this.disposing !== undefined) {
			return;
		}
		this.saveTimer = setTimeout(() => {
			this.saveTimer = undefined;
			void this.flush();
		}, this.saveDelayMs);
		this.saveTimer.unref?.();
	}

	protected cancelSaveTimer(): void {
		clearTimeout(this.saveTimer);
		this.saveTimer = undefined;
	}

	// Run `work` after every queued save or clear; its errors become warnings.
	protected enqueue(work: () => Promise<unknown>): Promise<void> {
		this.queue = this.queue
			.then(() => this.ready)
			.then(work)
			.then(
				() => undefined,
				(error) => {
					this.warn(`usage store failed: ${errorMessage(error)}`);
				},
			);
		return this.queue;
	}
}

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
				if (!emptyCounts(counts) && validCounts(counts)) {
					this.markDirty(provider);
				}
			});
		} catch (error) {
			this.warn(`usage tracking failed for a request: ${errorMessage(error)}`);
		}
	}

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

	flush(): Promise<void> {
		return this.enqueue(() => this.saveDirty(0));
	}

	async settled(): Promise<void> {
		await this.ready;
		for (let queue = this.queue; ; queue = this.queue) {
			await queue;
			if (queue === this.queue) {
				return;
			}
		}
	}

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

	protected advance(): void {
		this.event((tracker) => {
			for (const provider of this.changedProviders(() => {
				tracker.advance(this.now());
			})) {
				this.markDirty(provider);
			}
		});
	}

	protected changes(
		provider: TrackedProvider | undefined,
		work: () => void,
	): boolean {
		const changed = this.changedProviders(work);
		return provider === undefined
			? changed.length > 0
			: changed.includes(provider);
	}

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

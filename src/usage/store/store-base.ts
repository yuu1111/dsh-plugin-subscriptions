import { join } from "node:path";
import { dshHomePath } from "@deepseek-ai/dsh-home-paths";
import { errorMessage } from "../../core/http.js";
import {
	type TrackedProvider,
	USAGE_ADVANCE_INTERVAL_MS,
	USAGE_DIR_SEGMENTS,
	USAGE_FILES,
	USAGE_LOCK_STALE_MS,
	USAGE_SAVE_DELAY_MS,
	USAGE_TRACKED_PROVIDERS,
} from "../constants.js";
import type { DaySums, ModelSums, UsageMeta } from "../usage-schema.js";
import type { WindowTracker } from "../windows/window-tracker.js";
import type { EntryKind, WindowUsageEntry } from "../windows/window-types.js";
import { aggregateDelta } from "./aggregate-merge.js";
import type { Aggregate, Held, WindowStoreOptions } from "./store-types.js";
import { getOrCreate } from "./store-util.js";
import {
	nodeUsageFileSystem,
	type UsageFileSystem,
	type UsageLock,
	usageLock,
	usageLockWaitMs,
} from "./usage-files.js";

/**
 * ウィンドウストアの状態フィールドとパス組み立てを持つ基底クラス
 */
export abstract class StoreBase {
	readonly dir: string;
	readonly ready: Promise<void>;
	protected readonly fs: UsageFileSystem;
	protected readonly now: () => number;
	protected readonly warn: (message: string) => void;
	protected readonly saveDelayMs: number;
	protected readonly lockStaleMs: number;
	protected live: WindowTracker | undefined;
	protected meta: UsageMeta | undefined;
	// Events that arrived before the files were loaded, applied in order once they are.
	protected readonly early: (() => void)[] = [];
	// Providers with changes not yet saved.
	protected readonly dirty = new Set<TrackedProvider>();
	// Per provider and entry id: the model sums this process has committed for the entry (its last saved view).
	protected readonly baselines = new Map<
		TrackedProvider,
		Map<string, Aggregate>
	>();
	// Last committed local view of held sums, by account and series.
	protected readonly heldBaselines = new Map<
		TrackedProvider,
		Map<string, Held>
	>();
	// Unsaved held-sum promotions: heldKey(account, seriesKey) -> entryId that received the held counts.
	protected readonly heldPromotions = new Map<
		TrackedProvider,
		Map<string, string>
	>();
	// Ids found both open and closed on disk at load (a crash between the two writes); removed from `open.json` at the next save.
	protected readonly staleOpen = new Map<TrackedProvider, Set<string>>();
	// Set once loading finished, whether or not tracking is enabled.
	protected loaded = false;
	// Entries drained from the tracker after closing, until their closed line is committed.
	protected readonly closing = new Map<
		TrackedProvider,
		Map<string, WindowUsageEntry>
	>();
	// Entry ids whose series was classified after they were saved, with the new kind.
	protected readonly reclassified = new Map<
		TrackedProvider,
		Map<string, EntryKind>
	>();
	protected saveTimer: ReturnType<typeof setTimeout> | undefined;
	protected advanceTimer: ReturnType<typeof setInterval> | undefined;
	protected queue: Promise<void> = Promise.resolve();
	protected disposing: Promise<void> | undefined;

	constructor(options: WindowStoreOptions = {}) {
		this.dir = options.dir ?? dshHomePath(...USAGE_DIR_SEGMENTS);
		this.fs = options.fs ?? nodeUsageFileSystem;
		this.now = options.now ?? Date.now;
		this.warn = options.onWarn ?? (() => undefined);
		this.saveDelayMs = options.saveDelayMs ?? USAGE_SAVE_DELAY_MS;
		this.lockStaleMs = options.lockStaleMs ?? USAGE_LOCK_STALE_MS;
		// the first start's instant is taken now, before any request can
		// be counted; loading only decides whether an earlier start already set it.
		const startedAt = this.now();
		this.ready = this.load(startedAt)
			.catch((error) => {
				this.live = undefined;
				this.warn(`usage tracking disabled: ${errorMessage(error)}`);
			})
			.finally(() => {
				this.loaded = true;
				for (const run of this.early.splice(0)) {
					run();
				}
			});
		const interval = options.advanceIntervalMs ?? USAGE_ADVANCE_INTERVAL_MS;
		this.advanceTimer = setInterval(() => {
			this.advance();
		}, interval);
		this.advanceTimer.unref?.();
	}

	// When per-account tracking started; undefined before {@link ready} or when tracking is disabled.
	get trackingStartedAt(): number | undefined {
		return this.live === undefined ? undefined : this.meta?.trackingStartedAt;
	}

	// The live in-memory tracker; undefined before {@link ready} or when tracking is disabled.
	get tracker(): WindowTracker | undefined {
		return this.live;
	}

	// This process's in-memory view of a provider's entries, for the reader
	// includes the tracker's open entries, with their unsaved counts, and the
	// closed ones not yet written to their year file. Copies; never I/O.
	entries(provider: TrackedProvider): WindowUsageEntry[] {
		const closing = [...(this.closing.get(provider)?.values() ?? [])].map(
			(entry) => structuredClone(entry),
		);
		return [...(this.live?.entries(provider) ?? []), ...closing];
	}

	// This process's counts not yet saved, per entry id: its in-memory sums
	// minus what it last committed. A reader adds them to the stored
	// copy of an id another process may also write, because the in-memory
	// entry is never refreshed with that process's commits.
	unsavedDeltas(provider: TrackedProvider): Map<string, ModelSums> {
		const baseline = this.baselineOf(provider);
		return new Map(
			this.entries(provider).map((entry) => [
				entry.id,
				aggregateDelta(entry, baseline.get(entry.id)).models,
			]),
		);
	}

	// Daily portion of unsavedDeltas; old window totals may have no date allocation.
	unsavedDayDeltas(provider: TrackedProvider): Map<string, DaySums> {
		const baseline = this.baselineOf(provider);
		return new Map(
			this.entries(provider).map((entry) => [
				entry.id,
				aggregateDelta(entry, baseline.get(entry.id)).days ?? {},
			]),
		);
	}

	// The provider's clear cut-off as this process knows it; undefined when never cleared or tracking is off.
	clearedAt(provider: TrackedProvider): number | undefined {
		return this.live === undefined ? undefined : this.meta?.clearedAt[provider];
	}

	protected abstract load(startedAt: number): Promise<void>;
	protected abstract advance(): void;
	protected abstract markDirty(provider: TrackedProvider): void;
	protected abstract purge(
		provider: TrackedProvider,
		clearedAt: number,
	): Promise<void>;
	abstract flush(): Promise<void>;

	// The providers whose saved state `work` changed (the tracker's clock is not saved, so it does not count).
	protected changedProviders(work: () => void): TrackedProvider[] {
		const before = this.fingerprints();
		work();
		const after = this.fingerprints();
		return USAGE_TRACKED_PROVIDERS.filter(
			(provider) => before.get(provider) !== after.get(provider),
		);
	}

	protected fingerprints(): Map<TrackedProvider, string> {
		const state = this.live?.state();
		return new Map(
			USAGE_TRACKED_PROVIDERS.map((provider) => [
				provider,
				JSON.stringify([
					state?.accounts.filter((account) => account.provider === provider),
					state?.entries.filter((entry) => entry.provider === provider),
				]),
			]),
		);
	}

	protected baselineOf(provider: TrackedProvider): Map<string, Aggregate> {
		return getOrCreate(this.baselines, provider, () => new Map());
	}

	protected closingOf(
		provider: TrackedProvider,
	): Map<string, WindowUsageEntry> {
		return getOrCreate(this.closing, provider, () => new Map());
	}

	// How long a waiting caller waits for a held lock: long enough for a lock held from the start to turn stale.
	protected lockWaitMs(): number {
		return usageLockWaitMs(this.lockStaleMs);
	}

	protected lock(name: string): UsageLock {
		return usageLock(this.fs, this.dir, name, this.now, this.lockStaleMs);
	}

	protected providerDir(provider: TrackedProvider): string {
		return join(this.dir, provider);
	}

	protected openPath(provider: TrackedProvider): string {
		return join(this.providerDir(provider), USAGE_FILES.open);
	}

	protected closedPath(provider: TrackedProvider, year: number): string {
		return join(
			this.providerDir(provider),
			`${USAGE_FILES.closedPrefix}${year}${USAGE_FILES.closedSuffix}`,
		);
	}

	protected async closedPaths(provider: TrackedProvider): Promise<string[]> {
		return (await this.fs.readdir(this.providerDir(provider)))
			.filter(
				(name) =>
					name.startsWith(USAGE_FILES.closedPrefix) &&
					name.endsWith(USAGE_FILES.closedSuffix),
			)
			.map((name) => join(this.providerDir(provider), name));
	}
}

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
	protected readonly early: (() => void)[] = [];
	protected readonly dirty = new Set<TrackedProvider>();
	protected readonly baselines = new Map<
		TrackedProvider,
		Map<string, Aggregate>
	>();
	protected readonly heldBaselines = new Map<
		TrackedProvider,
		Map<string, Held>
	>();
	protected readonly heldPromotions = new Map<
		TrackedProvider,
		Map<string, string>
	>();
	protected readonly staleOpen = new Map<TrackedProvider, Set<string>>();
	protected loaded = false;
	protected readonly closing = new Map<
		TrackedProvider,
		Map<string, WindowUsageEntry>
	>();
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

	get trackingStartedAt(): number | undefined {
		return this.live === undefined ? undefined : this.meta?.trackingStartedAt;
	}

	get tracker(): WindowTracker | undefined {
		return this.live;
	}

	entries(provider: TrackedProvider): WindowUsageEntry[] {
		const closing = [...(this.closing.get(provider)?.values() ?? [])].map(
			(entry) => structuredClone(entry),
		);
		return [...(this.live?.entries(provider) ?? []), ...closing];
	}

	unsavedDeltas(provider: TrackedProvider): Map<string, ModelSums> {
		const baseline = this.baselineOf(provider);
		return new Map(
			this.entries(provider).map((entry) => [
				entry.id,
				aggregateDelta(entry, baseline.get(entry.id)).models,
			]),
		);
	}

	unsavedDayDeltas(provider: TrackedProvider): Map<string, DaySums> {
		const baseline = this.baselineOf(provider);
		return new Map(
			this.entries(provider).map((entry) => [
				entry.id,
				aggregateDelta(entry, baseline.get(entry.id)).days ?? {},
			]),
		);
	}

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

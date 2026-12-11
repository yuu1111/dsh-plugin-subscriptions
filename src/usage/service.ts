import { isAbsolute, join, relative, sep } from "node:path";
import { parseJsonText } from "../core/json-text.js";
import { type TrackedProvider, USAGE_FILES } from "./constants.js";
import { combineDays, combineModels } from "./schema-sums.js";
import { parseMeta, parsePreTracking } from "./store/schema-parse.js";
import {
	type CachedFile,
	isClosedFile,
	mergeStoredCopy,
	parseClosedFile,
	parseOpen,
	SERVICE_ERRORS,
	type StoredSummary,
	summarizeStored,
} from "./store/service-files.js";
import {
	errorCode,
	nodeUsageFileSystem,
	readOptional,
	type UsageFileSystem,
} from "./store/usage-files.js";
import type { WindowStore } from "./store/window-store.js";
import type {
	PreTracking,
	PreTrackingStatus,
} from "./tracking/pre-tracking.js";
import type { UsageView, ViewQuery } from "./windows/view-types.js";
import type {
	ObservedWindow,
	WindowUsageEntry,
} from "./windows/window-types.js";
import { buildUsageView } from "./windows/window-view.js";

/**
 * 使用量サービスがウィンドウストアに求める機能
 */
export type UsageStoreView = Pick<
	WindowStore,
	| "dir"
	| "ready"
	| "trackingStartedAt"
	| "tracker"
	| "entries"
	| "unsavedDeltas"
	| "unsavedDayDeltas"
	| "clearedAt"
	| "clearProvider"
>;

/**
 * 使用量サービスの生成オプション
 */
export interface UsageServiceOptions {
	store: UsageStoreView;
	preTracking?: Pick<PreTracking, "status">;
	fs?: UsageFileSystem;
}

/**
 * アカウント単位の使用量を問い合わせる条件
 */
export interface AccountUsageQuery extends ViewQuery {
	provider: TrackedProvider;
	account: string;
}

/**
 * アカウント単位の使用量の表示と読み取り時の異常
 */
export interface AccountUsageResult {
	view: UsageView;
	errors: string[];
}

/**
 * 履歴の削除結果
 */
export interface ClearResult {
	clearedAt: number;
	errors: string[];
}

/**
 * 1 プロバイダーの使用量の状態をまとめたスナップショット
 *
 * 同じファイルを何度も読み込まないよう、1 度の読み込みで作る
 */
export interface ProviderUsageSnapshot {
	provider: TrackedProvider;
	entries: WindowUsageEntry[];
	errors: string[];
	total: PreTrackingStatus;
	clearedAt?: number;
	trackingStartedAt: number;
	accounts: string[];
	stored: StoredSummary;
	observed: (account: string) => ObservedWindow[];
}

/**
 * このプロセスでは使用量追跡が無効になっているか、サービスが破棄されている
 */
export class UsageUnavailable extends Error {
	readonly code = "USAGE_UNAVAILABLE";
}

interface ProviderCache {
	files: Map<string, CachedFile>;
	total?: PreTrackingStatus;
}

interface Loaded {
	entries: WindowUsageEntry[];
	errors: string[];
	total: PreTrackingStatus;
	clearedAt?: number;
}

/**
 * 使用量の履歴を読み取り、表示用に整えて削除も扱うサービス
 */
export class UsageService {
	private readonly store: UsageStoreView;
	private readonly preTracking: Pick<PreTracking, "status"> | undefined;
	private readonly fs: UsageFileSystem;
	private readonly caches = new Map<TrackedProvider, ProviderCache>();
	private readonly generations = new Map<TrackedProvider, number>();
	private disposed = false;

	constructor(options: UsageServiceOptions) {
		this.store = options.store;
		this.preTracking = options.preTracking;
		this.fs = options.fs ?? nodeUsageFileSystem;
	}

	async snapshot(provider: TrackedProvider): Promise<ProviderUsageSnapshot> {
		const { entries, errors, total, clearedAt } = await this.load(provider);
		const trackingStartedAt = this.store.trackingStartedAt;
		if (trackingStartedAt === undefined) {
			throw new UsageUnavailable(SERVICE_ERRORS.inactive);
		}
		const cutoff = clearedAt ?? Number.NEGATIVE_INFINITY;
		const accountSet = new Set<string>();
		for (const entry of entries) {
			if (entry.countedFrom >= cutoff) {
				accountSet.add(entry.account);
			}
		}
		const accounts = [...accountSet].sort();
		const stored = summarizeStored(entries, total, clearedAt);
		return {
			provider,
			entries,
			errors,
			total,
			...(clearedAt === undefined ? {} : { clearedAt }),
			trackingStartedAt,
			accounts,
			stored,
			observed: (account) =>
				this.store.tracker?.observedWindows(provider, account) ?? [],
		};
	}

	async read(query: AccountUsageQuery): Promise<AccountUsageResult> {
		const { provider, account, ...viewQuery } = query;
		const snap = await this.snapshot(provider);
		const view = buildUsageView(
			{
				provider,
				account,
				entries: snap.entries,
				observed: snap.observed(account),
				trackingStartedAt: snap.trackingStartedAt,
				...(snap.clearedAt === undefined ? {} : { clearedAt: snap.clearedAt }),
				preTracking: snap.total,
			},
			viewQuery,
		);
		return { view, errors: snap.errors };
	}

	async accounts(provider: TrackedProvider): Promise<string[]> {
		return [
			...new Set((await this.visible(provider)).map((entry) => entry.account)),
		].sort();
	}

	async summary(provider: TrackedProvider): Promise<StoredSummary> {
		const { entries, total, clearedAt } = await this.load(provider);
		return summarizeStored(entries, total, clearedAt);
	}

	private async visible(
		provider: TrackedProvider,
	): Promise<WindowUsageEntry[]> {
		const { entries, clearedAt } = await this.load(provider);
		return entries.filter(
			(entry) => entry.countedFrom >= (clearedAt ?? Number.NEGATIVE_INFINITY),
		);
	}

	async clear(provider: TrackedProvider): Promise<ClearResult> {
		this.ensureOpen();
		const before = this.store.clearedAt(provider) ?? Number.NEGATIVE_INFINITY;
		this.invalidate(provider);
		const errors: string[] = [];
		let threw = false;
		try {
			await this.store.clearProvider(provider);
		} catch (error) {
			threw = true;
			errors.push(
				SERVICE_ERRORS.clearIncomplete(
					this.relativeLabel(provider, error),
					error,
				),
			);
		} finally {
			this.invalidate(provider);
		}
		const clearedAt = this.store.clearedAt(provider);
		if (clearedAt === undefined || (threw && clearedAt <= before)) {
			throw new Error(errors[0] ?? SERVICE_ERRORS.clearNotRecorded(provider));
		}
		return { clearedAt, errors };
	}

	dispose(): void {
		this.disposed = true;
		this.caches.clear();
	}

	private relativeLabel(provider: TrackedProvider, error: unknown): string {
		const path =
			typeof error === "object" &&
			error !== null &&
			"path" in error &&
			typeof error.path === "string"
				? error.path
				: undefined;
		const inside =
			path === undefined ? undefined : relative(this.store.dir, path);
		if (
			inside === undefined ||
			inside === "" ||
			isAbsolute(inside) ||
			inside.startsWith("..")
		) {
			return `${provider}/`;
		}
		return inside.split(sep).join("/");
	}

	private ensureOpen(): void {
		if (this.disposed) {
			throw new UsageUnavailable(SERVICE_ERRORS.disposed);
		}
	}

	private invalidate(provider: TrackedProvider): void {
		this.generations.set(provider, (this.generations.get(provider) ?? 0) + 1);
		this.caches.delete(provider);
	}

	private async load(provider: TrackedProvider): Promise<Loaded> {
		this.ensureOpen();
		await this.store.ready;
		for (;;) {
			this.ensureOpen();
			const generation = this.generations.get(provider) ?? 0;
			const cache: ProviderCache = {
				files: new Map(this.caches.get(provider)?.files),
			};
			const previousTotal = this.caches.get(provider)?.total;
			const cutoff = await this.readClearCutoff(provider);
			const files = await this.readFiles(provider, cache);
			const total: PreTrackingStatus =
				cutoff !== undefined
					? { state: "cleared" }
					: (previousTotal ?? (await this.readTotal(provider, files.errors)));
			const after = await this.readClearCutoff(provider);
			this.ensureOpen();
			if (
				cutoff !== after ||
				generation !== (this.generations.get(provider) ?? 0)
			) {
				continue;
			}
			if (
				total.state === "cleared" ||
				(total.state === "stored" && total.total.v === 2)
			) {
				cache.total = total;
			}
			this.caches.set(provider, cache);
			return {
				entries: this.combine(provider, files.entries),
				errors: files.errors,
				total,
				...(cutoff === undefined ? {} : { clearedAt: cutoff }),
			};
		}
	}

	private async readClearCutoff(
		provider: TrackedProvider,
	): Promise<number | undefined> {
		const local = this.store.clearedAt(provider);
		try {
			const raw = await readOptional(
				this.fs,
				join(this.store.dir, USAGE_FILES.meta),
			);
			const shared =
				raw === undefined
					? undefined
					: parseMeta(parseJsonText(raw))?.clearedAt[provider];
			if (shared === undefined) {
				return local;
			}
			return local === undefined ? shared : Math.max(local, shared);
		} catch {
			return local;
		}
	}

	private combine(
		provider: TrackedProvider,
		stored: readonly WindowUsageEntry[],
	): WindowUsageEntry[] {
		const deltas = this.store.unsavedDeltas(provider);
		const dayDeltas = this.store.unsavedDayDeltas(provider);
		const withDelta = stored.map((entry) => {
			const delta = deltas.get(entry.id);
			const days = dayDeltas.get(entry.id);
			return {
				...entry,
				...(delta === undefined
					? {}
					: { models: combineModels(entry.models, delta) }),
				...(days === undefined ? {} : { days: combineDays(entry.days, days) }),
			};
		});
		const preferred = new Map<string, WindowUsageEntry>();
		for (const entry of withDelta) {
			const kept = preferred.get(entry.id);
			if (
				kept === undefined ||
				(kept.status === "open" && entry.status !== "open")
			) {
				preferred.set(entry.id, entry);
			}
		}
		const memory = this.store.entries(provider).map((entry) => {
			const copy = preferred.get(entry.id);
			return copy === undefined ? entry : mergeStoredCopy(entry, copy);
		});
		return [...memory, ...withDelta];
	}

	private async readFiles(
		provider: TrackedProvider,
		cache: ProviderCache,
	): Promise<{ entries: WindowUsageEntry[]; errors: string[] }> {
		const dir = join(this.store.dir, provider);
		let listed: string[];
		try {
			listed = await this.fs.readdir(dir);
		} catch (error) {
			return {
				entries: [],
				errors: [SERVICE_ERRORS.unreadable(`${provider}/`, error)],
			};
		}
		const names = listed
			.filter((name) => name === USAGE_FILES.open || isClosedFile(name))
			.sort();
		for (const cached of cache.files.keys()) {
			if (!names.includes(cached)) {
				cache.files.delete(cached);
			}
		}
		const ordered = [
			...names.filter((name) => name === USAGE_FILES.open),
			...names.filter(isClosedFile),
		];
		const entries: WindowUsageEntry[] = [];
		const errors: string[] = [];
		for (const name of ordered) {
			const file = await this.readFile(
				provider,
				join(dir, name),
				`${provider}/${name}`,
				cache.files.get(name),
			);
			if (file === undefined) {
				cache.files.delete(name);
			} else {
				cache.files.set(name, file);
				entries.push(...file.entries);
				errors.push(...file.errors);
			}
		}
		return { entries, errors };
	}

	private async readFile(
		provider: TrackedProvider,
		path: string,
		label: string,
		cached: CachedFile | undefined,
	): Promise<CachedFile | undefined> {
		try {
			const stat = await this.fs.stat(path);
			const key = `${stat.mtimeMs}:${stat.ctimeMs ?? ""}:${stat.size ?? ""}`;
			if (cached?.key === key) {
				return cached;
			}
			const text = await readOptional(this.fs, path);
			if (text === undefined) {
				return undefined;
			}
			const parse = label.endsWith(USAGE_FILES.open)
				? parseOpen
				: parseClosedFile;
			return { key, ...parse(provider, label, text) };
		} catch (error) {
			if (errorCode(error) === "ENOENT") {
				return undefined;
			}
			return {
				key: "",
				entries: [],
				errors: [SERVICE_ERRORS.unreadable(label, error)],
			};
		}
	}

	private async readTotal(
		provider: TrackedProvider,
		errors: string[],
	): Promise<PreTrackingStatus> {
		const status = (await this.preTracking?.status(provider)) ?? {
			state: "unavailable" as const,
		};
		if (status.state !== "not-computed") {
			return status;
		}
		const label = `${provider}/${USAGE_FILES.preTracking}`;
		try {
			const text = await readOptional(
				this.fs,
				join(this.store.dir, provider, USAGE_FILES.preTracking),
			);
			if (
				text !== undefined &&
				parsePreTracking(parseJsonText(text)) === undefined
			) {
				errors.push(SERVICE_ERRORS.preTrackingInvalid(label));
			}
		} catch (error) {
			errors.push(
				error instanceof SyntaxError
					? SERVICE_ERRORS.preTrackingInvalid(label)
					: SERVICE_ERRORS.unreadable(label, error),
			);
		}
		return status;
	}
}

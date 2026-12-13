import { rename } from "node:fs/promises";
import { join } from "node:path";
import { errorMessage } from "../../core/http.js";
import { parseJsonText } from "../../core/json-text.js";
import {
	type TrackedProvider,
	USAGE_FILES,
	USAGE_LOCK_WAIT_MS,
	USAGE_TRACKED_PROVIDERS,
} from "../constants.js";
import type { OpenFile, UsageMeta } from "../usage-schema.js";
import { WindowTracker } from "../windows/window-tracker.js";
import type {
	AccountState,
	EntryKind,
	TrackerState,
	WindowUsageEntry,
} from "../windows/window-types.js";
import {
	heldKey,
	heldState,
	pickAggregate,
	stateUnderClear,
} from "./aggregate-merge.js";
import {
	type ClosedLine,
	dropUnreferenced,
	parseClosed,
} from "./closed-lines.js";
import { closedYear, parseOpenFile } from "./schema-parse.js";
import { StoreBase } from "./store-base.js";
import { closeAtDiscovery, getOrCreate } from "./store-util.js";
import {
	errorCode,
	readOptional,
	readUsageMeta,
	writeAtomic,
} from "./usage-files.js";

/**
 * 使用量ファイルの読み込みと起動時の復元を担う層
 */
export abstract class StoreRead extends StoreBase {
	protected readMeta(): Promise<UsageMeta | undefined> {
		return readUsageMeta(this.dir);
	}

	protected async readOpen(
		provider: TrackedProvider,
	): Promise<OpenFile & { text?: string; dropped?: number }> {
		const path = this.openPath(provider);
		const text = await readOptional(path);
		if (text === undefined) {
			return { v: 1, entries: [], accounts: [] };
		}
		let parsed: ReturnType<typeof parseOpenFile>;
		try {
			parsed = parseOpenFile(provider, parseJsonText(text));
		} catch {
			parsed = undefined;
		}
		if (parsed === undefined) {
			const aside = `${path}${USAGE_FILES.corruptMark}${Date.now()}`;
			try {
				await rename(path, aside);
			} catch (error) {
				if (errorCode(error) !== "ENOENT") {
					throw error;
				}
			}
			this.warn(`usage file ${path} was unreadable and was moved to ${aside}`);
			return { v: 1, entries: [], accounts: [] };
		}
		if (parsed.dropped > 0) {
			this.warn(
				`usage file ${path}: ${parsed.dropped} invalid record(s) ignored`,
			);
		}
		return { ...parsed.file, text, dropped: parsed.dropped };
	}

	protected async keepDroppedAside(
		provider: TrackedProvider,
		file: { text?: string; dropped?: number },
	): Promise<void> {
		if ((file.dropped ?? 0) === 0 || file.text === undefined) {
			return;
		}
		const aside = `${this.openPath(provider)}${USAGE_FILES.corruptMark}${Date.now()}`;
		await writeAtomic(aside, file.text);
		this.warn(
			`usage file ${this.openPath(provider)}: the original with its invalid record(s) was copied to ${aside}`,
		);
	}

	protected async readClosed(
		provider: TrackedProvider,
		path: string,
	): Promise<ClosedLine[]> {
		return parseClosed(provider, (await readOptional(path)) ?? "");
	}

	protected async closedIds(
		provider: TrackedProvider,
		entries?: readonly WindowUsageEntry[],
	): Promise<Set<string>> {
		const ids = new Set<string>();
		const paths =
			entries === undefined
				? await this.closedPaths(provider)
				: [
						...new Set(
							entries.map((entry) =>
								this.closedPath(provider, closedYear(entry)),
							),
						),
					];
		for (const path of paths) {
			for (const line of await this.readClosed(provider, path)) {
				if (line.entry !== undefined) {
					ids.add(line.entry.id);
				}
			}
		}
		return ids;
	}

	protected async load(startedAt: number): Promise<void> {
		const meta = await this.loadMeta(startedAt);
		const state: TrackerState = { v: 1, accounts: [], entries: [] };
		for (const provider of USAGE_TRACKED_PROVIDERS) {
			if (meta.clearedAt[provider] !== undefined) {
				await this.purge(provider, meta.clearedAt[provider]).catch((error) => {
					this.warn(
						`usage history for ${provider} could not be fully removed after its clear; retried later: ${errorMessage(error)}`,
					);
				});
			}
			const restored = await this.restore(
				provider,
				startedAt,
				meta.clearedAt[provider] ?? Number.NEGATIVE_INFINITY,
			);
			state.accounts.push(...restored.accounts);
			state.entries.push(...restored.entries);
		}
		this.live = new WindowTracker({
			trackingStartedAt: meta.trackingStartedAt,
			clearedAt: { ...meta.clearedAt },
			state,
			onWarn: this.warn,
			onClose: (entry) => {
				this.markDirty(entry.provider);
				void this.flush();
			},
			onReclassify: (change) => {
				const map =
					this.reclassified.get(change.provider) ??
					new Map<string, EntryKind>();
				for (const id of change.ids) {
					map.set(id, change.kind);
				}
				this.reclassified.set(change.provider, map);
				this.markDirty(change.provider);
			},
			onHeldPromote: (promotion) => {
				const map = getOrCreate(
					this.heldPromotions,
					promotion.provider,
					() => new Map(),
				);
				map.set(
					heldKey(promotion.account, promotion.seriesKey),
					promotion.entryId,
				);
			},
		});
		this.meta = meta;
		this.live.advance(Date.now());
		for (const provider of USAGE_TRACKED_PROVIDERS) {
			if (
				(this.staleOpen.get(provider)?.size ?? 0) > 0 ||
				(this.closing.get(provider)?.size ?? 0) > 0
			) {
				this.markDirty(provider);
			}
		}
	}

	protected async loadMeta(startedAt: number): Promise<UsageMeta> {
		const release = await this.acquireMetaLock();
		try {
			const existing = await this.readMeta();
			if (existing !== undefined) {
				return existing;
			}
			const created: UsageMeta = {
				v: 1,
				trackingStartedAt: startedAt,
				clearedAt: {},
			};
			await writeAtomic(
				join(this.dir, USAGE_FILES.meta),
				`${JSON.stringify(created, null, 2)}\n`,
			);
			return created;
		} finally {
			await release();
		}
	}

	protected async acquireMetaLock(): Promise<() => Promise<void>> {
		const release = await this.lock(USAGE_FILES.metaLock).acquire(
			USAGE_LOCK_WAIT_MS,
		);
		if (release === undefined) {
			throw new Error(`the usage ${USAGE_FILES.meta} lock is held`);
		}
		return release;
	}

	protected async restore(
		provider: TrackedProvider,
		at: number,
		cutoff: number,
	): Promise<{ accounts: AccountState[]; entries: WindowUsageEntry[] }> {
		const file = await this.readOpen(provider);
		const closedIds = await this.closedIds(provider);
		const stale = new Set(
			file.entries
				.filter((entry) => closedIds.has(entry.id))
				.map((entry) => entry.id),
		);
		if (stale.size > 0) {
			this.staleOpen.set(provider, stale);
		}
		const entries = new Map(
			file.entries
				.filter(
					(entry) =>
						entry.status === "open" &&
						!stale.has(entry.id) &&
						entry.countedFrom >= cutoff,
				)
				.map((entry) => [entry.id, entry]),
		);
		const accounts = stateUnderClear(file, cutoff);
		const referred = dropUnreferenced(accounts, entries);
		const restored = [...entries.values()].filter((entry) =>
			referred.has(entry.id),
		);
		const orphans = [...entries.values()].filter(
			(entry) => !referred.has(entry.id),
		);
		for (const entry of orphans) {
			this.closingOf(provider).set(entry.id, closeAtDiscovery(entry, at));
		}
		this.baselines.set(
			provider,
			new Map(
				[...restored, ...orphans].map((entry) => [
					entry.id,
					pickAggregate(entry),
				]),
			),
		);
		this.heldBaselines.set(provider, heldState(accounts));
		return { accounts, entries: restored };
	}
}

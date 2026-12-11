import { join } from "node:path";
import { errorMessage } from "../../core/http.js";
import { parseJsonText } from "../../core/json-text.js";
import {
	type TrackedProvider,
	USAGE_FILES,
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
		return readUsageMeta(this.fs, this.dir);
	}

	// Read `open.json` with its exact text (so an unchanged save writes
	// nothing). A file that is not JSON or not an open file is moved aside
	// with a warning and read as empty, so one damaged file stops neither
	// counting nor saving.
	protected async readOpen(
		provider: TrackedProvider,
	): Promise<OpenFile & { text?: string; dropped?: number }> {
		const path = this.openPath(provider);
		const text = await readOptional(this.fs, path);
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
			const aside = `${path}${USAGE_FILES.corruptMark}${this.now()}`;
			try {
				await this.fs.rename(path, aside);
			} catch (error) {
				// Another process moved it aside first: it is gone either way.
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

	// Before a save rewrites an `open.json` that had invalid records, keep its
	// original text aside: usage is kept until the user clears it, and
	// the rewrite would remove them for good. A clear removes the copy with
	// the rest; after the rewrite there is nothing left to copy, so
	// this happens once per damage.
	protected async keepDroppedAside(
		provider: TrackedProvider,
		file: { text?: string; dropped?: number },
	): Promise<void> {
		if ((file.dropped ?? 0) === 0 || file.text === undefined) {
			return;
		}
		const aside = `${this.openPath(provider)}${USAGE_FILES.corruptMark}${this.now()}`;
		await writeAtomic(this.fs, aside, file.text);
		this.warn(
			`usage file ${this.openPath(provider)}: the original with its invalid record(s) was copied to ${aside}`,
		);
	}

	// The lines of one closed file; a line that is not a valid entry is kept verbatim and skipped by readers.
	protected async readClosed(
		provider: TrackedProvider,
		path: string,
	): Promise<ClosedLine[]> {
		return parseClosed(provider, (await readOptional(this.fs, path)) ?? "");
	}

	// Ids of the valid lines in the provider's closed files: all of them, or the year files of `entries`.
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

	// Load meta, purge what earlier clears left, and restore each provider's open entries and window state.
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
		this.live.advance(this.now());
		for (const provider of USAGE_TRACKED_PROVIDERS) {
			if (
				(this.staleOpen.get(provider)?.size ?? 0) > 0 ||
				(this.closing.get(provider)?.size ?? 0) > 0
			) {
				this.markDirty(provider);
			}
		}
	}

	// `meta.json`: read it, or create it on the first start. It is
	// written under the meta lock, so two processes starting at once agree on
	// one `trackingStartedAt`. An invalid file disables tracking (thrown) and
	// is never overwritten.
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
				this.fs,
				join(this.dir, USAGE_FILES.meta),
				`${JSON.stringify(created, null, 2)}\n`,
			);
			return created;
		} finally {
			await release();
		}
	}

	// The meta lock, or a throw when it stays held past the wait: `meta.json`
	// written by two processes at once could disagree on `trackingStartedAt`
	// or lose a `clearedAt`, so neither the first start nor a clear goes on
	// without it.
	protected async acquireMetaLock(): Promise<() => Promise<void>> {
		const release = await this.lock(USAGE_FILES.metaLock).acquire(
			this.lockWaitMs(),
		);
		if (release === undefined) {
			throw new Error(`the usage ${USAGE_FILES.meta} lock is held`);
		}
		return release;
	}

	// One provider's open entries and window state from `open.json`.
	// - An entry already in a closed file (a crash between the append and the
	//   open rewrite) is taken from there: the stale open copy is not
	//   restored, and the series that referred to it continues without it.
	// - An open entry no restored series refers to was another process's
	//   (both write one file, and the last writer's window state wins). No
	//   process may follow it after a restart, so it is closed at `at`, like
	//   an entry this process stops following after a clear, and
	//   moved to its closed file at the next save. A process still running
	//   that holds it adds its later counts to that closed line.
	// - What a failed purge left of a clear at `cutoff` (entries counted
	//   before it, window state written before it) is not restored;
	//   the purge is retried at the next clear or startup.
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
		// Loaded entries are already on disk: this process's committed share of
		// them is what it loaded, so only later counts are its delta.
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

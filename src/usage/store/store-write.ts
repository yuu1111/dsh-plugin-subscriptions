import { errorMessage } from "../../core/http.js";
import type { TrackedProvider } from "../constants.js";
import type { OpenFile } from "../usage-schema.js";
import type {
	AccountState,
	EntryKind,
	WindowUsageEntry,
} from "../windows/window-types.js";
import {
	heldState,
	mergeHeldAccounts,
	mergeQuotaFields,
	pickAggregate,
	stateUnderClear,
	withSums,
} from "./aggregate-merge.js";
import {
	type ClosedLine,
	parseClosed,
	reclassifyLines,
} from "./closed-lines.js";
import { closedYear } from "./schema-parse.js";
import { sanitizeAccount, sanitizeEntry } from "./schema-sanitize.js";
import { StoreRead } from "./store-read.js";
import type { ClosedWrite, SaveOutcome } from "./store-types.js";
import {
	closeAtDiscovery,
	getOrCreate,
	isAccount,
	isEntry,
} from "./store-util.js";
import { readOptional, writeAtomic } from "./usage-files.js";
import { planWrite } from "./write-plan.js";

/**
 * 使用量ファイルへの保存を担う層
 */
export abstract class StoreWrite extends StoreRead {
	// Move the tracker's closed entries into {@link closing}, so they are saved even if the tracker forgets them.
	protected collectClosed(): void {
		for (const entry of this.live?.drainClosed() ?? []) {
			this.closingOf(entry.provider).set(entry.id, entry);
		}
	}

	// Save every dirty provider; one whose lock was held or whose write failed
	// stays dirty and is re-tried after the save delay.
	// @param lockWaitMs - how long to wait for a held lock (shutdown only).
	// @returns the providers that could not be saved.
	protected async saveDirty(lockWaitMs: number): Promise<TrackedProvider[]> {
		const tracker = this.live;
		if (tracker === undefined) {
			return [];
		}
		// Apply resets due by now first, so a window another process already
		// closed at the same reset is closed here too before it is merged.
		for (const provider of this.changedProviders(() => {
			tracker.advance(this.now());
		})) {
			this.dirty.add(provider);
		}
		this.collectClosed();
		const failed: TrackedProvider[] = [];
		for (const provider of Array.from(this.dirty)) {
			this.dirty.delete(provider);
			const outcome = await this.saveProvider(provider, lockWaitMs);
			if (outcome !== "saved") {
				failed.push(provider);
				this.markDirty(provider);
			}
		}
		return failed;
	}

	protected async saveProvider(
		provider: TrackedProvider,
		lockWaitMs: number,
	): Promise<SaveOutcome> {
		let release: (() => Promise<void>) | undefined;
		try {
			release = await this.lock(provider).acquire(lockWaitMs);
			if (release === undefined) {
				return "held";
			}
			// Again under the lock: a window that closed while this waited must be
			// saved as closed, not written into `open.json` with a closed status.
			this.collectClosed();
			await this.adoptNewerClear(provider);
			await this.writeProvider(provider);
			return "saved";
		} catch (error) {
			this.warn(
				`usage save failed for ${provider}; the counts are kept and retried: ${errorMessage(error)}`,
			);
			return "failed";
		} finally {
			await release?.().catch((error) => {
				this.warn(
					`usage lock release failed for ${provider}: ${errorMessage(error)}`,
				);
			});
		}
	}

	// another process cleared `provider` since this one last looked.
	// Deltas of entries counted before the clear are dropped. Entries
	// counted from it on are committed, closed at this instant because this
	// process stops following them, and the provider is forgotten, so later
	// requests go to a Window 0 `cleared`.
	protected async adoptNewerClear(provider: TrackedProvider): Promise<void> {
		const stored = await this.readMeta();
		const clearedAt = stored?.clearedAt[provider];
		const tracker = this.live;
		if (
			clearedAt === undefined ||
			tracker === undefined ||
			this.meta === undefined ||
			clearedAt <= (this.meta.clearedAt[provider] ?? Number.NEGATIVE_INFINITY)
		) {
			return;
		}
		this.meta.clearedAt[provider] = clearedAt;
		const at = this.now();
		const closing = this.closingOf(provider);
		for (const entry of [...tracker.entries(provider), ...closing.values()]) {
			if (entry.countedFrom < clearedAt) {
				closing.delete(entry.id);
			} else if (entry.status === "open") {
				closing.set(entry.id, closeAtDiscovery(entry, at));
			}
		}
		this.reclassified.delete(provider);
		this.heldBaselines.delete(provider);
		this.heldPromotions.delete(provider);
		tracker.clear(provider, clearedAt);
	}

	// The read-merge-write of one provider, under its lock.
	protected async writeProvider(provider: TrackedProvider): Promise<void> {
		const tracker = this.live;
		if (tracker === undefined) {
			return;
		}
		const state = tracker.state();
		// `inMemory`: the open entries the tracker holds (not counts held between windows).
		const inMemory = state.entries.filter(
			(entry) => entry.provider === provider,
		);
		const closing = [...this.closingOf(provider).values()];
		const accounts = state.accounts.filter(
			(account) => account.provider === provider,
		);
		const cutoff = this.meta?.clearedAt[provider] ?? Number.NEGATIVE_INFINITY;
		const file = await this.readOpen(provider);
		const stored = new Map(file.entries.map((entry) => [entry.id, entry]));
		const baseline = this.baselineOf(provider);
		const stale = this.staleOpen.get(provider) ?? new Set<string>();

		const current = stateUnderClear(file, cutoff);
		const otherAccounts = current.filter(
			(account) => !accounts.some((own) => own.account === account.account),
		);
		const held = mergeHeldAccounts(
			accounts,
			current,
			this.heldBaselines.get(provider),
			this.heldPromotions.get(provider),
			stored,
		);

		// Any in-memory entry (even one never saved by this process whose deterministic
		// id was independently derived by another process) may have been closed
		// elsewhere. Check closed year files for all in-memory entries so late deltas
		// merge into the closed line instead of being written back as stale open rows.
		const closedElsewhere =
			inMemory.length === 0
				? new Set<string>()
				: await this.closedIds(provider, inMemory);
		const { open, closed } = planWrite({
			inMemory,
			closing,
			fileEntries: file.entries,
			stored,
			stale,
			cutoff,
			baseline,
			transfers: held.transfers,
			closedElsewhere,
		});

		const reclassified =
			this.reclassified.get(provider) ?? new Map<string, EntryKind>();
		await this.writeClosed(provider, closed, stored, reclassified);
		const next: OpenFile = {
			v: 1,
			...(Number.isFinite(cutoff) ? { clearedAt: cutoff } : {}),
			entries: [...open.values()]
				.map((entry) => this.allowed(entry))
				.filter(isEntry),
			accounts: [...otherAccounts, ...held.accounts]
				.map((account) => this.allowedAccount(provider, account))
				.filter(isAccount),
		};
		await this.rewriteOpen(provider, file, next);
		this.commitWritten(
			provider,
			{ inMemory, closing, accounts },
			cutoff,
			reclassified,
		);
	}

	protected async rewriteOpen(
		provider: TrackedProvider,
		file: OpenFile & { text?: string; dropped?: number },
		next: OpenFile,
	): Promise<void> {
		const text = `${JSON.stringify(next, null, 2)}\n`;
		if (text === file.text) {
			return;
		}
		await this.keepDroppedAside(provider, file);
		if (next.entries.length === 0 && next.accounts.length === 0) {
			await this.fs.rm(this.openPath(provider));
		} else {
			await writeAtomic(this.fs, this.openPath(provider), text);
		}
	}

	protected commitWritten(
		provider: TrackedProvider,
		written: {
			inMemory: readonly WindowUsageEntry[];
			closing: readonly WindowUsageEntry[];
			accounts: readonly AccountState[];
		},
		cutoff: number,
		reclassified: Map<string, EntryKind>,
	): void {
		// Committed: what was written becomes this process's baseline. Closed
		// entries are final, so only the open ones in memory keep one.
		this.baselines.set(
			provider,
			new Map(
				written.inMemory
					.filter((entry) => entry.countedFrom >= cutoff)
					.map((entry) => [entry.id, pickAggregate(entry)]),
			),
		);
		this.heldBaselines.set(provider, heldState(written.accounts));
		this.heldPromotions.delete(provider);
		// The rest of the snapshot: entries counted before the cut-off, dropped.
		for (const entry of written.closing) {
			this.closingOf(provider).delete(entry.id);
		}
		this.staleOpen.delete(provider);
		reclassified.clear();
	}

	// The closed lines are on disk, even if the `open.json` rewrite after them
	// fails: record that now, so a retry does not add the same delta to them
	// again. A closed entry leaves {@link closing}, and its open copy, still in
	// `open.json` until the rewrite succeeds, is stale (the closed copy wins,
	// so readers use the closed copy). An entry still open here but closed by another process
	// gets its baseline moved to what was just added.
	protected closedCommitted(
		provider: TrackedProvider,
		closed: readonly ClosedWrite[],
	): void {
		const baseline = this.baselineOf(provider);
		const stale = getOrCreate(
			this.staleOpen,
			provider,
			() => new Set<string>(),
		);
		for (const { entry, intoExisting } of closed) {
			if (intoExisting === true) {
				baseline.set(entry.id, pickAggregate(entry));
				continue;
			}
			this.closingOf(provider).delete(entry.id);
			baseline.delete(entry.id);
			stale.add(entry.id);
		}
	}

	// Write closed entries to their year files, before `open.json`,
	// and apply pending reclassifications to saved lines. A new id is
	// appended; an id already in its file gets the delta added to that line,
	// which is then the final copy (an append that crashed before the open
	// rewrite, or another process's close of a shared entry).
	protected async writeClosed(
		provider: TrackedProvider,
		closed: readonly ClosedWrite[],
		stored: ReadonlyMap<string, WindowUsageEntry>,
		reclassified: ReadonlyMap<string, EntryKind>,
	): Promise<void> {
		const byPath = new Map<string, ClosedWrite[]>();
		for (const write of closed) {
			const path = this.closedPath(provider, closedYear(write.entry));
			byPath.set(path, [...(byPath.get(path) ?? []), write]);
		}
		if (reclassified.size > 0) {
			for (const path of await this.closedPaths(provider)) {
				if (!byPath.has(path)) {
					byPath.set(path, []);
				}
			}
		}
		for (const [path, writes] of byPath) {
			await this.writeClosedFile(provider, path, writes, stored, reclassified);
			// Per file: a later file's failure must not make this one's retry add its deltas twice.
			this.closedCommitted(provider, writes);
		}
	}

	// One closed file: reclassify its saved lines, then apply each write to it.
	protected async writeClosedFile(
		provider: TrackedProvider,
		path: string,
		writes: readonly ClosedWrite[],
		stored: ReadonlyMap<string, WindowUsageEntry>,
		reclassified: ReadonlyMap<string, EntryKind>,
	): Promise<void> {
		const text = (await readOptional(this.fs, path)) ?? "";
		const lines = parseClosed(provider, text);
		const index = new Map(
			lines.flatMap((line, at) =>
				line.entry === undefined ? [] : [[line.entry.id, at] as const],
			),
		);
		let rewrite = reclassifyLines(lines, reclassified);
		const appended: string[] = [];
		for (const write of writes) {
			const outcome = this.applyClosedWrite(
				write,
				{ lines, index, stored, reclassified },
				appended,
			);
			rewrite = rewrite || outcome;
		}
		if (rewrite) {
			await writeAtomic(
				this.fs,
				path,
				lines.map((line) => `${line.text}\n`).join(""),
			);
		} else if (appended.length > 0) {
			await this.fs.mkdir(this.providerDir(provider));
			// An earlier append cut short (a full disk) left a line with no end:
			// start on a new line, so the next entry is not glued to it and lost.
			const separator = text === "" || text.endsWith("\n") ? "" : "\n";
			await this.fs.appendFile(
				path,
				`${separator}${appended.map((line) => `${line}\n`).join("")}`,
			);
		}
	}

	// Apply one write to the lines of its closed file; true when an existing line was replaced.
	protected applyClosedWrite(
		{ entry, delta, intoExisting }: ClosedWrite,
		file: {
			lines: ClosedLine[];
			index: Map<string, number>;
			stored: ReadonlyMap<string, WindowUsageEntry>;
			reclassified: ReadonlyMap<string, EntryKind>;
		},
		appended: string[],
	): boolean {
		const { lines, index, stored, reclassified } = file;
		const at = index.get(entry.id);
		if (intoExisting === true) {
			const line = at === undefined ? undefined : lines[at]?.entry;
			if (line === undefined || at === undefined) {
				return false;
			}
			const merged = withSums(line, line, delta);
			const final = this.allowed({
				...merged,
				...mergeQuotaFields(merged, entry),
			});
			if (final === undefined) {
				return false;
			}
			lines[at] = { text: JSON.stringify(final), entry: final };
			return true;
		}
		// Once a closed line exists it is authoritative, even if a failed
		// open-file rewrite left a stale copy of the same id.
		const base =
			(at === undefined ? undefined : lines[at]?.entry) ?? stored.get(entry.id);
		const final = this.allowed(
			withSums(
				{ ...entry, kind: reclassified.get(entry.id) ?? entry.kind },
				base,
				delta,
			),
		);
		if (final === undefined) {
			return false;
		}
		const text = JSON.stringify(final);
		if (at === undefined) {
			appended.push(text);
			index.set(entry.id, lines.length);
			lines.push({ text, entry: final });
			return false;
		}
		lines[at] = { text, entry: final };
		return true;
	}

	// The allowlisted copy of an entry; an entry that fails validation is not written.
	protected allowed(entry: WindowUsageEntry): WindowUsageEntry | undefined {
		const clean = sanitizeEntry(entry.provider, entry);
		if (clean === undefined) {
			this.warn(`usage entry ${entry.id} failed validation and was not saved`);
		}
		return clean;
	}

	// The allowlisted copy of an account state; an invalid account state is not written to `open.json`.
	protected allowedAccount(
		provider: TrackedProvider,
		account: AccountState,
	): AccountState | undefined {
		const clean = sanitizeAccount(provider, account);
		if (clean === undefined) {
			this.warn(
				`usage account state ${provider}/${account.account} failed validation and was not saved`,
			);
		}
		return clean;
	}
}

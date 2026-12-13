import { appendFile, mkdir, rm } from "node:fs/promises";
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
	protected collectClosed(): void {
		for (const entry of this.live?.drainClosed() ?? []) {
			this.closingOf(entry.provider).set(entry.id, entry);
		}
	}

	protected async saveDirty(lockWaitMs: number): Promise<TrackedProvider[]> {
		const tracker = this.live;
		if (tracker === undefined) {
			return [];
		}
		for (const provider of this.changedProviders(() => {
			tracker.advance(Date.now());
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
		const at = Date.now();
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

	protected async writeProvider(provider: TrackedProvider): Promise<void> {
		const tracker = this.live;
		if (tracker === undefined) {
			return;
		}
		const state = tracker.state();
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
			await rm(this.openPath(provider), { force: true });
		} else {
			await writeAtomic(this.openPath(provider), text);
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
		for (const entry of written.closing) {
			this.closingOf(provider).delete(entry.id);
		}
		this.staleOpen.delete(provider);
		reclassified.clear();
	}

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
			this.closedCommitted(provider, writes);
		}
	}

	protected async writeClosedFile(
		provider: TrackedProvider,
		path: string,
		writes: readonly ClosedWrite[],
		stored: ReadonlyMap<string, WindowUsageEntry>,
		reclassified: ReadonlyMap<string, EntryKind>,
	): Promise<void> {
		const text = (await readOptional(path)) ?? "";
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
			await writeAtomic(path, lines.map((line) => `${line.text}\n`).join(""));
		} else if (appended.length > 0) {
			await mkdir(this.providerDir(provider), { recursive: true });
			const separator = text === "" || text.endsWith("\n") ? "" : "\n";
			await appendFile(
				path,
				`${separator}${appended.map((line) => `${line}\n`).join("")}`,
				{ mode: 0o600 },
			);
		}
	}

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

	protected allowed(entry: WindowUsageEntry): WindowUsageEntry | undefined {
		const clean = sanitizeEntry(entry.provider, entry);
		if (clean === undefined) {
			this.warn(`usage entry ${entry.id} failed validation and was not saved`);
		}
		return clean;
	}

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

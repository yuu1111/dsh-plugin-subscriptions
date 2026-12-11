import { join } from "node:path";
import { errorMessage } from "../../core/http.js";
import {
	type TrackedProvider,
	USAGE_FILES,
	USAGE_TRACKED_PROVIDERS,
} from "../constants.js";
import type { OpenFile } from "../usage-schema.js";
import { stateUnderClear } from "./aggregate-merge.js";
import { StoreWrite } from "./store-write.js";
import { errorCode, writeAtomic } from "./usage-files.js";

/**
 * プロバイダー単位のクリアと削除を担う層
 */
export abstract class StoreClear extends StoreWrite {
	// Clear in this process: cut-off first, then forget, then purge (this provider's failure is thrown).
	protected async clear(provider: TrackedProvider): Promise<void> {
		const at = this.now();
		const release = await this.acquireMetaLock();
		try {
			const meta = (await this.readMeta()) ?? this.meta;
			if (meta === undefined) {
				throw new Error("usage tracking is not active");
			}
			const prev = meta.clearedAt[provider];
			meta.clearedAt[provider] =
				prev === undefined ? at : Math.max(prev + 1, at);
			await writeAtomic(
				this.fs,
				join(this.dir, USAGE_FILES.meta),
				`${JSON.stringify(meta, null, 2)}\n`,
			);
			this.meta = { ...meta, clearedAt: { ...meta.clearedAt } };
		} finally {
			await release();
		}
		const clearedAt = this.meta.clearedAt[provider] ?? at;
		this.forget(provider, clearedAt);
		for (const other of USAGE_TRACKED_PROVIDERS) {
			const cut = this.meta.clearedAt[other];
			if (other === provider || cut === undefined) {
				continue;
			}
			await this.purge(other, cut).catch((error) => {
				this.warn(
					`usage history for ${other} could not be fully removed after its clear; retried later: ${errorMessage(error)}`,
				);
			});
		}
		await this.purge(provider, clearedAt);
	}

	// Drop this process's memory of `provider` (entries, deltas, pending closes).
	protected forget(provider: TrackedProvider, clearedAt: number): void {
		const tracker = this.live;
		this.baselines.delete(provider);
		this.heldBaselines.delete(provider);
		this.heldPromotions.delete(provider);
		this.staleOpen.delete(provider);
		this.closing.delete(provider);
		this.reclassified.delete(provider);
		this.dirty.delete(provider);
		tracker?.clear(provider, clearedAt);
	}

	// Remove everything of `provider` counted before `clearedAt`, under its
	// lock: `pre-tracking.json` (never recomputed after a clear, C4), entries
	// of `open.json` and the closed files counted before it (a file left empty
	// is deleted), the window state in `open.json`, and the directory once
	// empty. Idempotent, so it is safe to re-run at every startup.
	protected async purge(
		provider: TrackedProvider,
		clearedAt: number,
	): Promise<void> {
		const release = await this.lock(provider).acquire(this.lockWaitMs());
		if (release === undefined) {
			throw new Error(`the ${provider} usage lock is held`);
		}
		try {
			await this.fs.rm(
				join(this.providerDir(provider), USAGE_FILES.preTracking),
			);
			const file = await this.readOpen(provider);
			const kept = file.entries.filter(
				(entry) => entry.countedFrom >= clearedAt,
			);
			const accounts = stateUnderClear(file, clearedAt);
			// Invalid records (no `countedFrom` to judge) go with the clear, like
			// the damaged files moved aside before it (below).
			if (kept.length === 0 && accounts.length === 0) {
				await this.fs.rm(this.openPath(provider));
			} else if (
				kept.length < file.entries.length ||
				accounts.length < file.accounts.length ||
				(file.dropped ?? 0) > 0
			) {
				const next: OpenFile = { v: 1, clearedAt, entries: kept, accounts };
				await writeAtomic(
					this.fs,
					this.openPath(provider),
					`${JSON.stringify(next, null, 2)}\n`,
				);
			}
			await this.purgeClosedFiles(provider, clearedAt);
			await this.purgeCorruptCopies(provider, clearedAt);
			if ((await this.fs.readdir(this.providerDir(provider))).length === 0) {
				await this.removeEmptyDir(provider);
			}
		} finally {
			await release();
		}
	}

	// Drop the closed lines counted before `clearedAt`; a file left empty is deleted.
	protected async purgeClosedFiles(
		provider: TrackedProvider,
		clearedAt: number,
	): Promise<void> {
		for (const path of await this.closedPaths(provider)) {
			const lines = await this.readClosed(provider, path);
			const survivors = lines.filter(
				(line) =>
					line.entry !== undefined && line.entry.countedFrom >= clearedAt,
			);
			if (survivors.length === lines.length) {
				continue;
			}
			if (survivors.length === 0) {
				await this.fs.rm(path);
			} else {
				await writeAtomic(
					this.fs,
					path,
					survivors.map((line) => `${line.text}\n`).join(""),
				);
			}
		}
	}

	// A damaged `open.json` moved aside before the clear holds pre-clear data too.
	protected async purgeCorruptCopies(
		provider: TrackedProvider,
		clearedAt: number,
	): Promise<void> {
		for (const name of await this.fs.readdir(this.providerDir(provider))) {
			const mark = name.indexOf(USAGE_FILES.corruptMark);
			if (
				mark >= 0 &&
				Number(name.slice(mark + USAGE_FILES.corruptMark.length)) < clearedAt
			) {
				await this.fs.rm(join(this.providerDir(provider), name));
			}
		}
	}

	protected async removeEmptyDir(provider: TrackedProvider): Promise<void> {
		try {
			await this.fs.rm(this.providerDir(provider), { recursive: true });
		} catch (error) {
			if (errorCode(error) !== "ENOENT") {
				throw error;
			}
		}
	}
}

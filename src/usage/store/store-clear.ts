import { rm } from "node:fs/promises";
import { join } from "node:path";
import { errorMessage } from "../../core/http.js";
import {
	type TrackedProvider,
	USAGE_FILES,
	USAGE_LOCK_WAIT_MS,
	USAGE_TRACKED_PROVIDERS,
} from "../constants.js";
import type { OpenFile } from "../usage-schema.js";
import { stateUnderClear } from "./aggregate-merge.js";
import { StoreWrite } from "./store-write.js";
import { errorCode, listUsageFiles, writeAtomic } from "./usage-files.js";

/**
 * プロバイダー単位のクリアと削除を担う層
 */
export abstract class StoreClear extends StoreWrite {
	protected async clear(provider: TrackedProvider): Promise<void> {
		const at = Date.now();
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

	protected async purge(
		provider: TrackedProvider,
		clearedAt: number,
	): Promise<void> {
		const release = await this.lock(provider).acquire(USAGE_LOCK_WAIT_MS);
		if (release === undefined) {
			throw new Error(`the ${provider} usage lock is held`);
		}
		try {
			await rm(join(this.providerDir(provider), USAGE_FILES.preTracking), {
				force: true,
			});
			const file = await this.readOpen(provider);
			const kept = file.entries.filter(
				(entry) => entry.countedFrom >= clearedAt,
			);
			const accounts = stateUnderClear(file, clearedAt);
			if (kept.length === 0 && accounts.length === 0) {
				await rm(this.openPath(provider), { force: true });
			} else if (
				kept.length < file.entries.length ||
				accounts.length < file.accounts.length ||
				(file.dropped ?? 0) > 0
			) {
				const next: OpenFile = { v: 1, clearedAt, entries: kept, accounts };
				await writeAtomic(
					this.openPath(provider),
					`${JSON.stringify(next, null, 2)}\n`,
				);
			}
			await this.purgeClosedFiles(provider, clearedAt);
			await this.purgeCorruptCopies(provider, clearedAt);
			if ((await listUsageFiles(this.providerDir(provider))).length === 0) {
				await this.removeEmptyDir(provider);
			}
		} finally {
			await release();
		}
	}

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
				await rm(path, { force: true });
			} else {
				await writeAtomic(
					path,
					survivors.map((line) => `${line.text}\n`).join(""),
				);
			}
		}
	}

	protected async purgeCorruptCopies(
		provider: TrackedProvider,
		clearedAt: number,
	): Promise<void> {
		for (const name of await listUsageFiles(this.providerDir(provider))) {
			const mark = name.indexOf(USAGE_FILES.corruptMark);
			if (
				mark >= 0 &&
				Number(name.slice(mark + USAGE_FILES.corruptMark.length)) < clearedAt
			) {
				await rm(join(this.providerDir(provider), name), { force: true });
			}
		}
	}

	protected async removeEmptyDir(provider: TrackedProvider): Promise<void> {
		try {
			await rm(this.providerDir(provider), { recursive: true, force: true });
		} catch (error) {
			if (errorCode(error) !== "ENOENT") {
				throw error;
			}
		}
	}
}

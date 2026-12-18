import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { dshHomePath } from "@deepseek-ai/dsh-home-paths";
import { renameWithRetry } from "../core/fs-retry.js";
import { isRecord } from "../core/is-record.js";

export class PoolCooldown {
	private current: boolean | undefined;
	private writes: Promise<void> = Promise.resolve();
	private readonly path = dshHomePath(
		"plugins",
		"subscriptions",
		"pool-cooldown.json",
	);

	constructor(private readonly fallback: boolean) {
		try {
			const raw: unknown = JSON.parse(
				readFileSync(this.path, "utf8").replace(/^\uFEFF/, ""),
			);
			if (
				!isRecord(raw) ||
				(raw.cooldown !== undefined && typeof raw.cooldown !== "boolean")
			) {
				throw new Error("expected an optional boolean cooldown");
			}
			this.current = raw.cooldown;
		} catch (error) {
			if (
				!(error instanceof Error && "code" in error && error.code === "ENOENT")
			) {
				throw new Error(`Cannot read pool cooldown at ${this.path}`, {
					cause: error,
				});
			}
		}
	}

	get = (): boolean => this.current ?? this.fallback;

	set(cooldown: boolean, apply: (cooldown: boolean) => void): Promise<void> {
		const run = this.writes.then(async () => {
			await mkdir(dirname(this.path), { recursive: true });
			const temporary = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
			try {
				await writeFile(temporary, JSON.stringify({ cooldown }, null, 2), {
					mode: 0o600,
				});
				await renameWithRetry(temporary, this.path);
			} catch (error) {
				await rm(temporary, { force: true }).catch(() => undefined);
				throw error;
			}
			this.current = cooldown;
			apply(cooldown);
		});
		this.writes = run.catch(() => undefined);
		return run;
	}
}

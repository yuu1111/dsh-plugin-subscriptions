/**
 * Filesystem helpers that tolerate transient Windows sharing violations.
 */

import { rename } from "node:fs/promises";

const RENAME_RETRY_CODES: ReadonlySet<string> = new Set([
	"EPERM",
	"EBUSY",
	"EACCES",
]);
const RENAME_RETRIES = 5;
const RENAME_RETRY_DELAY_MS = 20;

/**
 * `rename` with a short bounded retry on share-mode conflicts. Exported for
 * the usage store, which writes its files the same way through an
 * injectable file system, hence `renameFn`.
 *
 * @param from - 移動元のパス
 * @param to - 移動先のパス
 * @param renameFn - rename の実装
 */
export async function renameWithRetry(
	from: string,
	to: string,
	renameFn: (from: string, to: string) => Promise<void> = rename,
): Promise<void> {
	for (let attempt = 0; ; attempt++) {
		try {
			await renameFn(from, to);
			return;
		} catch (error) {
			const code =
				error instanceof Error && "code" in error ? error.code : undefined;
			if (
				attempt >= RENAME_RETRIES ||
				typeof code !== "string" ||
				!RENAME_RETRY_CODES.has(code)
			) {
				throw error;
			}
			await new Promise((resolve) =>
				setTimeout(resolve, RENAME_RETRY_DELAY_MS * (attempt + 1)),
			);
		}
	}
}

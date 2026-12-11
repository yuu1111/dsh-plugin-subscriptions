/**
 * Windows の一時的な共有違反に対応するファイルシステム補助関数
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
 * 共有モードが競合した場合に、短時間かつ回数を限って `rename` を再試行する
 * 使用量ストアでも同じ方法でファイルを書き込むため、エクスポートする
 *
 * 使用量ストアではファイルシステム実装を注入できるため、`renameFn` を受け取る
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

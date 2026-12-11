/**
 * 認証ストアファイルの原子的な書き込みと、パスごとの書き込み直列化
 */

import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { SessionMap } from "./session-types.js";

/**
 * 所有者だけにアクセス権を付与し、ストア全体を原子的に保存する
 *
 * @param store - 書き込むストア全体
 * @param path - ストアファイルのパス
 */
export async function writeStore(
	store: SessionMap,
	path: string,
): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
	try {
		await writeFile(tmp, JSON.stringify(store, null, 2), { mode: 0o600 });
		await chmod(tmp, 0o600);
		await rename(tmp, path);
	} catch (error) {
		await rm(tmp, { force: true });
		throw error;
	}
}

/**
 * ストアのパスごとに書き込みキューを 1 つ設ける
 *
 * 変更のたびに単一の JSON ファイルを読み取り、更新して書き戻す
 *
 * ログイン、ログアウト、プロバイダーのアカウントごとのトークン更新は、それぞれ別のタイミングで書き込む
 * これらを直列化せずに並行して進めると、先にストアを読み取ったアカウントのエントリーが後続の書き込みで失われる
 *
 * 待機中の書き込みがなくなればキューを削除する
 *
 * そのため、マップにエントリーが残るのは書き込みの処理中だけ
 */
const writeChains = new Map<string, Promise<unknown>>();

/**
 * このストアのパスに対して、一連の読み取り・更新・書き戻しを、すでにキューに入っているすべての書き込みの後に実行する
 *
 * 呼び出し元は同期的にキューに入るため、呼び出し順と書き込み順は一致する
 *
 * @typeParam T - `action` の戻り値の型
 * @param path - 変更するストアファイル
 * @param action - 実行する読み取り・更新・書き戻し処理
 * @returns `action` の戻り値
 */
export async function serialize<T>(
	path: string,
	action: () => Promise<T>,
): Promise<T> {
	const previous = writeChains.get(path) ?? Promise.resolve();
	const next = previous.then(action, action);
	const tail = next.then(
		() => undefined,
		() => undefined,
	);
	writeChains.set(path, tail);
	try {
		return await next;
	} finally {
		if (writeChains.get(path) === tail) {
			writeChains.delete(path);
		}
	}
}

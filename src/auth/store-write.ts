/**
 * 認証ストアファイルの原子的な書き込みと、パスごとの書き込み直列化
 */

import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { SessionMap } from "./session-types.js";

/**
 * Persist the whole store atomically with owner-only permissions.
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
 * One write chain per store path. Every mutation is a read-modify-write of a
 * single JSON file, and the plugin has several independent writers — a login,
 * a logout, and one token refresh per provider account, each on its own
 * schedule. Overlapping them unserialized costs whichever account read the
 * store first its entry.
 *
 * A chain is dropped once nothing is queued behind it, so the map holds an
 * entry only while writes are in flight.
 */
const writeChains = new Map<string, Promise<unknown>>();

/**
 * Run one read-modify-write of a store path after every write already queued
 * for it. Callers join the chain synchronously, so call order is write order.
 *
 * @typeParam T - `action` の戻り値の型
 * @param path - the store file being mutated.
 * @param action - the read-modify-write to run.
 * @returns whatever `action` returns.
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

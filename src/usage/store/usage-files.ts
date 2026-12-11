import { randomUUID } from "node:crypto";
import {
	appendFile,
	mkdir,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { renameWithRetry } from "../../core/fs-retry.js";
import { parseJsonText } from "../../core/json-text.js";
import { USAGE_FILES, USAGE_LOCK_POLL_MS } from "../constants.js";
import type { UsageMeta } from "../usage-schema.js";
import { parseMeta } from "./schema-parse.js";

/**
 * ストアが必要とするファイル操作
 *
 * テストで失敗・停止を再現したり、操作を記録したりできるよう、差し替えられる
 *
 * パスは絶対パス
 */
export interface UsageFileSystem {
	readFile(path: string): Promise<string>;
	writeFile(
		path: string,
		data: string,
		options?: { exclusive?: boolean },
	): Promise<void>;
	appendFile(path: string, data: string): Promise<void>;
	rename(from: string, to: string): Promise<void>;
	rm(path: string, options?: { recursive?: boolean }): Promise<void>;
	mkdir(path: string): Promise<void>;
	readdir(path: string): Promise<string[]>;
	stat(
		path: string,
	): Promise<{ mtimeMs: number; ctimeMs?: number; size?: number }>;
}

/**
 * 実際のファイルシステム（node:fs/promises）
 */
export const nodeUsageFileSystem: UsageFileSystem = {
	readFile: (path) => readFile(path, "utf8"),
	writeFile: (path, data, options) =>
		writeFile(path, data, {
			mode: 0o600,
			...(options?.exclusive === true ? { flag: "wx" } : {}),
		}),
	appendFile: (path, data) => appendFile(path, data, { mode: 0o600 }),
	rename: (from, to) => rename(from, to),
	rm: (path, options) =>
		rm(path, { force: true, recursive: options?.recursive === true }),
	mkdir: async (path) => {
		await mkdir(path, { recursive: true });
	},
	readdir: async (path) => {
		try {
			return await readdir(path);
		} catch (error) {
			if (errorCode(error) === "ENOENT") {
				return [];
			}
			throw error;
		}
	},
	stat: (path) => stat(path),
};

/**
 * エラー（Node のファイルシステムエラーや DSH の `HarnessError`）に文字列の `code` があれば返す
 *
 * @param error - 調べるエラー
 * @returns `code` 文字列(無ければ `undefined`)
 */
export function errorCode(error: unknown): string | undefined {
	return error !== null &&
		typeof error === "object" &&
		"code" in error &&
		typeof error.code === "string"
		? error.code
		: undefined;
}

/**
 * ファイルの内容を文字列で返す
 *
 * ファイルがなければ `undefined` を返す
 *
 * @param fs - ファイルシステム
 * @param path - 読むファイルのパス
 * @returns ファイルの内容(無ければ `undefined`)
 */
export async function readOptional(
	fs: UsageFileSystem,
	path: string,
): Promise<string | undefined> {
	try {
		return await fs.readFile(path);
	} catch (error) {
		if (errorCode(error) === "ENOENT") {
			return undefined;
		}
		throw error;
	}
}

/**
 * `path` の内容を `data` でアトミックに置き換える
 *
 * 同じディレクトリに一時ファイルを
 * 書き込んでからリネームするため、読み込み中や異常終了後に書きかけのファイルが
 * 見えることはない
 *
 * 書き込みに失敗したら一時ファイルを削除する
 *
 * @param fs - ファイルシステム
 * @param path - 書き込み先のパス
 * @param data - 書き込む内容
 */
export async function writeAtomic(
	fs: UsageFileSystem,
	path: string,
	data: string,
): Promise<void> {
	await fs.mkdir(dirname(path));
	const tmp = `${path}${USAGE_FILES.tempMark}${process.pid}-${randomUUID()}`;
	try {
		await fs.writeFile(tmp, data);
		await renameWithRetry(tmp, path, (from, to) => fs.rename(from, to));
	} catch (error) {
		await fs.rm(tmp).catch(() => undefined);
		throw error;
	}
}

/** ロックファイルに記録する、取得したプロセスと取得時刻 */
interface LockRecord {
	pid: number;
	at: number;
	token: string;
}

/**
 * ロックに関する時間設定（ミリ秒）
 */
export interface LockTiming {
	staleMs: number;
	pollMs: number;
}

/**
 * 排他的に作成する、有効時間の上限付きロックファイル
 *
 * DSH ホームを共有する
 * 複数のプロセスが 1 ファイルを同時に読み込み・統合・書き込みしないようにする
 * 同じプロセス内では、ストアがすでに保存を 1 件ずつ実行している
 */
export class UsageLock {
	constructor(
		private readonly fs: UsageFileSystem,
		private readonly path: string,
		private readonly now: () => number,
		private readonly timing: LockTiming,
	) {}

	async acquire(waitMs = 0): Promise<(() => Promise<void>) | undefined> {
		for (let waited = 0; ; waited += this.timing.pollMs) {
			const token = randomUUID();
			if (await this.tryCreate(token)) {
				return () => this.release(token);
			}
			const held = await this.read();
			if (
				Math.abs(await this.age(held)) > this.timing.staleMs &&
				(await this.unchanged(held))
			) {
				await this.fs.rm(this.path);
				if (await this.tryCreate(token)) {
					return () => this.release(token);
				}
			}
			if (waited >= waitMs) {
				return undefined;
			}
			await sleep(this.timing.pollMs);
		}
	}

	private async tryCreate(token: string): Promise<boolean> {
		const record: LockRecord = { pid: process.pid, at: this.now(), token };
		await this.fs.mkdir(dirname(this.path));
		try {
			await this.fs.writeFile(this.path, JSON.stringify(record), {
				exclusive: true,
			});
			return true;
		} catch (error) {
			if (errorCode(error) === "EEXIST") {
				return false;
			}
			throw error;
		}
	}

	private async unchanged(judged: LockRecord | undefined): Promise<boolean> {
		return (await this.read())?.token === judged?.token;
	}

	private async age(record: LockRecord | undefined): Promise<number> {
		if (record !== undefined) {
			return this.now() - record.at;
		}
		try {
			return this.now() - (await this.fs.stat(this.path)).mtimeMs;
		} catch (error) {
			if (errorCode(error) === "ENOENT") {
				return 0;
			}
			throw error;
		}
	}

	private async read(): Promise<LockRecord | undefined> {
		try {
			const text = await readOptional(this.fs, this.path);
			const value = text === undefined ? undefined : parseJsonText(text);
			return isLockRecord(value) ? value : undefined;
		} catch {
			return undefined;
		}
	}

	private async release(token: string): Promise<void> {
		if ((await this.read())?.token === token) {
			await this.fs.rm(this.path);
		}
	}
}

/**
 * ロック `<dir>/<name>.lock`
 *
 * 同じプロバイダーのファイルに書き込む処理
 * （ウィンドウストア、追跡開始前の集計の保存、クリア時の削除）はすべて
 * 同じロックを取得するため、クリアと書き込みが途中で交錯することはない
 *
 * @param fs - ファイルシステム
 * @param dir - 使用量ディレクトリ
 * @param name - ロック名
 * @param now - 現在時刻を返す関数
 * @param staleMs - ロックを古いとみなすまでのミリ秒
 * @returns ロック
 */
export function usageLock(
	fs: UsageFileSystem,
	dir: string,
	name: string,
	now: () => number,
	staleMs: number,
): UsageLock {
	return new UsageLock(fs, join(dir, `${name}${USAGE_FILES.lockSuffix}`), now, {
		staleMs,
		pollMs: USAGE_LOCK_POLL_MS,
	});
}

/**
 * 取得済みのロックを呼び出し元が待つ時間
 *
 * 待ち始めた時点でロックが取得されたとしても、そのロックを引き継げるまで待てる長さ
 *
 * @param staleMs - ロックを古いとみなすまでのミリ秒
 * @returns 待機の上限ミリ秒
 */
export function usageLockWaitMs(staleMs: number): number {
	return staleMs + USAGE_LOCK_POLL_MS;
}

/**
 * `<dir>/meta.json` の内容
 *
 * ファイルがなければ `undefined` を返す
 *
 * @param fs - ファイルシステム
 * @param dir - 使用量ディレクトリ
 * @returns メタ情報(無ければ `undefined`)
 * @throws ファイルが存在しても、有効なメタデータファイルでなければ例外を投げる
 */
export async function readUsageMeta(
	fs: UsageFileSystem,
	dir: string,
): Promise<UsageMeta | undefined> {
	const text = await readOptional(fs, join(dir, USAGE_FILES.meta));
	if (text === undefined) {
		return undefined;
	}
	const meta = parseMeta(parseJsonText(text));
	if (meta === undefined) {
		throw new Error(`${USAGE_FILES.meta} is not a valid usage meta file`);
	}
	return meta;
}

function isLockRecord(value: unknown): value is LockRecord {
	if (value === null || typeof value !== "object") {
		return false;
	}
	return (
		"pid" in value &&
		typeof value.pid === "number" &&
		"at" in value &&
		typeof value.at === "number" &&
		Number.isFinite(value.at) &&
		"token" in value &&
		typeof value.token === "string"
	);
}

/**
 * `ms` が経過すると待機が完了する
 *
 * 待機中にプロセスが終了しないよう、タイマーを参照付きにする
 * ロックの待機には上限があり、終了時にタイマーを `unref` すると、
 * 保留中の合計を保存も報告もしないまま、待機中に Node が終了しうる
 *
 * @param ms - 待機するミリ秒
 * @returns 待機処理と、待機を即座に完了させてタイマーを解除する `cancel`
 */
export function sleep(ms: number): Promise<void> & { cancel: () => void } {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let done: () => void = () => undefined;
	const wait = new Promise<void>((resolve) => {
		done = resolve;
		timer = setTimeout(resolve, ms);
	});
	return Object.assign(wait, {
		cancel: () => {
			clearTimeout(timer);
			done();
		},
	});
}

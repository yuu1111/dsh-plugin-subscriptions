import { randomUUID } from "node:crypto";
import {
	mkdir,
	readdir,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { renameWithRetry } from "../../core/fs-retry.js";
import { parseJsonText } from "../../core/json-text.js";
import {
	USAGE_FILES,
	USAGE_LOCK_POLL_MS,
	USAGE_LOCK_STALE_MS,
} from "../constants.js";
import type { UsageMeta } from "../usage-schema.js";
import { parseMeta } from "./schema-parse.js";

/**
 * 初回保存前の空履歴と読み取り障害を区別する
 *
 * @param dir - 使用量ディレクトリ
 * @returns 初回保存前は空配列、それ以外はファイル名の一覧
 */
export async function listUsageFiles(dir: string): Promise<string[]> {
	try {
		return await readdir(dir);
	} catch (error) {
		if (errorCode(error) === "ENOENT") {
			return [];
		}
		throw error;
	}
}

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
 * @param path - 読むファイルのパス
 * @returns ファイルの内容(無ければ `undefined`)
 */
export async function readOptional(path: string): Promise<string | undefined> {
	try {
		return await readFile(path, "utf8");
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
 * 同じディレクトリに一時ファイルを書き込んでからリネームするため、読み込み中や異常終了後に書きかけのファイルが見えることはない
 *
 * 書き込みに失敗したら一時ファイルを削除する
 *
 * @param path - 書き込み先のパス
 * @param data - 書き込む内容
 */
export async function writeAtomic(path: string, data: string): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const tmp = `${path}${USAGE_FILES.tempMark}${process.pid}-${randomUUID()}`;
	try {
		await writeFile(tmp, data, { mode: 0o600 });
		await renameWithRetry(tmp, path);
	} catch (error) {
		await rm(tmp, { force: true }).catch(() => undefined);
		throw error;
	}
}

/**
 * ロックファイルに記録する、取得したプロセスと取得時刻
 */
interface LockRecord {
	pid: number;
	at: number;
	token: string;
}

/**
 * 排他的に作成する、有効時間の上限付きロックファイル
 *
 * DSH ホームを共有する
 * 複数のプロセスが 1 ファイルを同時に読み込み・統合・書き込みしないようにする
 * 同じプロセス内では、ストアがすでに保存を 1 件ずつ実行している
 */
export class UsageLock {
	private readonly path: string;

	constructor(dir: string, name: string) {
		this.path = join(dir, name + USAGE_FILES.lockSuffix);
	}

	async acquire(waitMs: number): Promise<(() => Promise<void>) | undefined> {
		for (let waited = 0; ; waited += USAGE_LOCK_POLL_MS) {
			const token = randomUUID();
			if (await this.tryCreate(token)) {
				return () => this.release(token);
			}
			const held = await this.read();
			if (
				Math.abs(await this.age(held)) > USAGE_LOCK_STALE_MS &&
				(await this.unchanged(held))
			) {
				await rm(this.path, { force: true });
				if (await this.tryCreate(token)) {
					return () => this.release(token);
				}
			}
			if (waited >= waitMs) {
				return undefined;
			}
			await sleep(USAGE_LOCK_POLL_MS);
		}
	}

	private async tryCreate(token: string): Promise<boolean> {
		const record: LockRecord = { pid: process.pid, at: Date.now(), token };
		await mkdir(dirname(this.path), { recursive: true });
		try {
			await writeFile(this.path, JSON.stringify(record), {
				mode: 0o600,
				flag: "wx",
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
			return Date.now() - record.at;
		}
		try {
			return Date.now() - (await stat(this.path)).mtimeMs;
		} catch (error) {
			if (errorCode(error) === "ENOENT") {
				return 0;
			}
			throw error;
		}
	}

	private async read(): Promise<LockRecord | undefined> {
		try {
			const text = await readOptional(this.path);
			const value = text === undefined ? undefined : parseJsonText(text);
			return isLockRecord(value) ? value : undefined;
		} catch {
			return undefined;
		}
	}

	private async release(token: string): Promise<void> {
		if ((await this.read())?.token === token) {
			await rm(this.path, { force: true });
		}
	}
}

/**
 * `<dir>/meta.json` の内容
 *
 * ファイルがなければ `undefined` を返す
 *
 * @param dir - 使用量ディレクトリ
 * @returns メタ情報(無ければ `undefined`)
 * @throws ファイルが存在しても、有効なメタデータファイルでなければ例外を投げる
 */
export async function readUsageMeta(
	dir: string,
): Promise<UsageMeta | undefined> {
	const text = await readOptional(join(dir, USAGE_FILES.meta));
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
 * ロックの待機には上限があり、終了時にタイマーを `unref` すると、保留中の合計を保存も報告もしないまま、待機中に Node が終了しうる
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

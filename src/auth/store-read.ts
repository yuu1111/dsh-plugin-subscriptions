/**
 * 認証ストアファイルの場所の解決と読み込み・正規化
 */

import { readFile, rm } from "node:fs/promises";
import { dshHomePath } from "@deepseek-ai/dsh-home-paths";
import { isRecord } from "../core/is-record.js";
import { parseJsonText } from "../core/json-text.js";
import { PROVIDER_IDS } from "../core/provider-id.js";
import { accountKeyOf, migrateCodex } from "./account-resolve.js";
import {
	type CodexSession,
	isValidSessionShape,
	type SessionMap,
	type StoredSession,
} from "./session-types.js";
import { writeStore } from "./store-write.js";

/**
 * 認証ストアファイルの絶対パス
 *
 * @returns `dshHomePath('plugins', 'subscriptions', 'auth.json')`
 */
export function authFilePath(): string {
	return dshHomePath("plugins", "subscriptions", "auth.json");
}

/**
 * プラグインの改名前に使っていたストアの保存先
 *
 * 初回の読み取り時に移行する
 */
function legacyAuthFilePath(): string {
	return dshHomePath("plugins", "router", "auth.json");
}

function isNotFound(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/**
 * ストア全体を読み取る
 *
 * ファイルがなければ空のストアとして扱う
 *
 * トークンを通知なしで捨てるとユーザーが原因を特定できないため、不正な JSON やエントリーは例外とする
 * 単一アカウント形式のエントリーはメモリー上で移行し、次回の書き込みで新しい形式を保存する
 *
 * @param path - ストアファイルのパス
 *   既定値は {@link authFilePath}
 * @returns 解析済みのセッションマップ
 */
export async function loadStore(path = authFilePath()): Promise<SessionMap> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		if (!isNotFound(error)) {
			throw error;
		}
		if (path !== authFilePath()) {
			return {};
		}
		try {
			text = await readFile(legacyAuthFilePath(), "utf8");
		} catch (legacyError) {
			if (isNotFound(legacyError)) {
				return {};
			}
			throw legacyError;
		}
		const migrated = parseStore(text, legacyAuthFilePath());
		await writeStore(migrated, path);
		await rm(legacyAuthFilePath(), { force: true });
		return migrated;
	}
	return parseStore(text, path);
}

/**
 * `path` から読み取ったストアの JSON を解析して移行する
 *
 * アカウントのエントリーに限り、トークンが空または欠落して形式が不正なら、例外にせずスキップする
 *
 * この破損は、キーチェーンからのインポートに失敗した場合に実際に観測された
 * 1 件の不正なエントリーで全プロバイダーの状態を確認できなくなるのを避けるためだ
 *
 * トークンのないセッションは使えないため、スキップしても有用なデータは失われない
 * 次回の書き込みではスキップしたエントリーを含めずに保存する
 *
 * 不正な JSON やトップレベルがオブジェクトでない場合など、ファイル自体が壊れていると分かる構造上の異常では、引き続き例外を投げる
 */
function parseStore(text: string, path: string): SessionMap {
	let parsed: unknown;
	try {
		parsed = parseJsonText(text);
	} catch (error) {
		throw new Error(
			`subscriptions auth store at ${path} is not valid JSON; fix or delete the file`,
			{ cause: error },
		);
	}
	if (!isRecord(parsed)) {
		throw new Error(
			`subscriptions auth store at ${path} must be a JSON object keyed by provider; fix or delete the file`,
		);
	}
	const raw = parsed;
	const store: SessionMap = {};
	for (const provider of PROVIDER_IDS) {
		const entry = parseProviderEntry(provider, raw[provider]);
		if (entry !== undefined) {
			Object.assign(store, { [provider]: entry });
		}
	}
	if (store.codex !== undefined) {
		migrateCodex(store.codex);
	}
	return store;
}

/**
 * 読み込んだストアのプロバイダーエントリー 1 件を正規化する
 *
 * スキップする場合は undefined を返す
 *
 * @param provider - エントリーを所有するプロバイダー ID
 * @param entry - ストアファイルから読み取った未加工のエントリー
 * @returns 正規化したエントリー
 *   使用できなければ undefined
 */
function parseProviderEntry(
	provider: (typeof PROVIDER_IDS)[number],
	entry: unknown,
): Record<string, unknown> | undefined {
	if (entry === undefined) {
		return undefined;
	}
	if (!isRecord(entry)) {
		console.warn(
			`subscriptions auth store: entry "${provider}" is not an object; skipped`,
		);
		return undefined;
	}
	const record = entry;
	if (typeof record.accessToken === "string") {
		return parseLegacyEntry(provider, record);
	}
	const accounts = record.accounts;
	if (!isRecord(accounts)) {
		console.warn(
			`subscriptions auth store: entry "${provider}" has no accounts map; skipped`,
		);
		return undefined;
	}
	if (record.default !== undefined && typeof record.default !== "string") {
		console.warn(
			`subscriptions auth store: entry "${provider}" default is not a string; skipped`,
		);
		return undefined;
	}
	const kept: Record<string, StoredSession> = {};
	for (const [account, session] of Object.entries(accounts)) {
		if (isValidSessionShape(session)) {
			kept[account] = session;
		} else {
			console.warn(
				`subscriptions auth store: entry "${provider}/${account}" has no usable accessToken/refreshToken/expiresAt; skipped`,
			);
		}
	}
	if (Object.keys(kept).length === 0) {
		return undefined;
	}
	const validDefault =
		record.default === undefined || record.default in kept
			? (record.default as string | undefined)
			: Object.keys(kept)[0];
	return { ...record, default: validDefault, accounts: kept };
}

/**
 * 単一セッションの旧形式エントリーを、複数アカウント形式に変換する
 *
 * @param provider - エントリーを所有するプロバイダー ID
 * @param record - トップレベルにトークンを持つ旧形式エントリー
 * @returns 変換したエントリー
 *   トークンを使用できなければ undefined
 */
function parseLegacyEntry(
	provider: (typeof PROVIDER_IDS)[number],
	record: Record<string, unknown>,
): Record<string, unknown> | undefined {
	if (!isValidSessionShape(record)) {
		console.warn(
			`subscriptions auth store: legacy entry "${provider}" has no usable tokens; skipped`,
		);
		return undefined;
	}
	const key =
		provider === "codex"
			? (record as CodexSession).accountId
			: accountKeyOf(provider, record);
	return { default: key, accounts: { [key]: record } };
}

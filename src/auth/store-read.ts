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
 * Absolute path of the auth store file.
 *
 * @returns `dshHomePath('plugins', 'subscriptions', 'auth.json')`.
 */
export function authFilePath(): string {
	return dshHomePath("plugins", "subscriptions", "auth.json");
}

/** Store location used before the plugin was renamed; migrated on first read. */
function legacyAuthFilePath(): string {
	return dshHomePath("plugins", "router", "auth.json");
}

function isNotFound(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/**
 * Read the whole store. A missing file is an empty store; malformed JSON or a
 * malformed entry throws, because silently discarding tokens would strand the
 * user without a diagnosis. Single-account entries are migrated in memory;
 * the next write persists the new shape.
 *
 * @param path - store file path; defaults to {@link authFilePath}.
 * @returns the parsed session map.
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
 * Parse and migrate store JSON read from `path`. An ACCOUNT entry whose shape
 * is invalid (empty or missing tokens — corruption seen in the wild from a
 * broken keychain import) is SKIPPED instead of rejected: one bad entry must
 * not blind every provider's status read, and a session without tokens is
 * unusable by definition, so nothing of value is discarded. The next write
 * persists the store without the skipped entry. Structural failures (invalid
 * JSON, a non-object file) still throw — those say the file itself is broken.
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
 * Normalize one provider entry of the raw store, or undefined when it is skipped.
 *
 * @param provider - provider id owning the entry
 * @param entry - raw entry value read from the store file
 * @returns the normalized entry, or undefined when the entry is unusable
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
 * Convert a single-session legacy entry into the multi-account shape.
 *
 * @param provider - provider id owning the entry
 * @param record - legacy entry carrying top-level tokens
 * @returns the converted entry, or undefined when the tokens are unusable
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

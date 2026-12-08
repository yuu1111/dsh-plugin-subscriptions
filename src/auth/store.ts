/**
 * 認証ストアの公開 API: アカウントの一覧・取得・保存・削除・既定の設定
 */

import type { ProviderId } from "../core/provider-id.js";
import {
	accountKeyOf,
	reconcileCodexIdentity,
	resolveAccount,
	resolveCodexReference,
} from "./account-resolve.js";
import {
	type AccountEntry,
	assertSessionShape,
	type CodexSession,
	isCodexSession,
	type ProviderAccounts,
	type SessionOf,
} from "./session-types.js";
import { authFilePath, loadStore } from "./store-read.js";
import { serialize, writeStore } from "./store-write.js";

/**
 * Resolve a persisted legacy account key to its canonical account identity.
 * For Codex, a reference that matches no key or alias also resolves through
 * a unique login email or workspace ID (see {@link resolveCodexReference}).
 *
 * @param provider - 対象のプロバイダー
 * @param account - 永続化されていたアカウントキー
 * @param path - ストアファイルのパス
 * @returns 正規のアカウントキー
 */
export async function resolveAccountKey(
	provider: ProviderId,
	account: string,
	path = authFilePath(),
): Promise<string> {
	const entry = (await loadStore(path))[provider];
	if (entry === undefined) {
		return account;
	}
	const key = resolveAccount(entry, account);
	if (provider === "codex" && !Object.hasOwn(entry.accounts, key)) {
		return resolveCodexReference(entry as ProviderAccounts<CodexSession>, key);
	}
	return key;
}

/**
 * List one provider's accounts, default first.
 *
 * @typeParam K - プロバイダー ID
 * @param provider - the provider route.
 * @param path - store file path; defaults to {@link authFilePath}.
 * @returns the account entries in stable order (empty when logged out).
 */
export async function listAccounts<K extends ProviderId>(
	provider: K,
	path = authFilePath(),
): Promise<AccountEntry<SessionOf<K>>[]> {
	const entry = (await loadStore(path))[provider];
	if (entry === undefined) {
		return [];
	}
	const accounts = Object.entries(entry.accounts).map(([key, session]) => ({
		key,
		session,
	}));
	accounts.sort(
		(a, b) => Number(b.key === entry.default) - Number(a.key === entry.default),
	);
	return accounts;
}

/**
 * Read one account's session.
 *
 * @typeParam K - プロバイダー ID
 * @param provider - the provider route.
 * @param account - the account key; defaults to the provider's default account.
 * @param path - store file path; defaults to {@link authFilePath}.
 * @returns the stored session, or `undefined` when absent.
 */
export async function getAccountSession<K extends ProviderId>(
	provider: K,
	account?: string,
	path = authFilePath(),
): Promise<SessionOf<K> | undefined> {
	const entry = (await loadStore(path))[provider];
	if (entry === undefined) {
		return undefined;
	}
	const key = account ?? entry.default;
	if (key === undefined) {
		return undefined;
	}
	return entry.accounts[resolveAccount(entry, key)] as SessionOf<K> | undefined;
}

/**
 * Write one account's session, preserving the others. The first account of a
 * provider becomes its default.
 *
 * The session is validated before it lands: a corrupt entry written here
 * would fail every later read of the whole store (one bad entry breaks all
 * providers' status), so the write path must be as strict as the read path.
 *
 * @typeParam K - プロバイダー ID
 * @param provider - the provider route.
 * @param account - the account key (see {@link accountKeyOf}).
 * @param session - the fresh session from a login or refresh.
 * @param path - store file path; defaults to {@link authFilePath}.
 * @throws when the session is missing accessToken/refreshToken/expiresAt.
 */
export async function saveAccountSession<K extends ProviderId>(
	provider: K,
	account: string,
	session: SessionOf<K>,
	path = authFilePath(),
): Promise<void> {
	assertSessionShape(provider, account, session);
	return serialize(path, async () => {
		const store = await loadStore(path);
		const entry = store[provider] as ProviderAccounts<SessionOf<K>> | undefined;
		if (entry !== undefined) {
			account = resolveAccount(entry, account);
			if (
				provider === "codex" &&
				store.codex !== undefined &&
				isCodexSession(session)
			) {
				account =
					reconcileCodexIdentity(store.codex, session) ??
					accountKeyOf("codex", session);
			}
		}
		Object.assign(store, {
			[provider]: {
				...entry,
				default: entry?.default ?? account,
				accounts: { ...entry?.accounts, [account]: session },
			} satisfies ProviderAccounts<SessionOf<K>>,
		});
		await writeStore(store, path);
	});
}

/**
 * Delete one account's session (logout). Deleting the default moves the badge
 * to the next remaining account.
 *
 * @param provider - the provider route.
 * @param account - the account key.
 * @param path - store file path; defaults to {@link authFilePath}.
 */
export async function deleteAccountSession(
	provider: ProviderId,
	account: string,
	path = authFilePath(),
): Promise<void> {
	return serialize(path, async () => {
		const store = await loadStore(path);
		const entry = store[provider];
		if (entry === undefined) {
			return;
		}
		account = resolveAccount(entry, account);
		if (!Object.hasOwn(entry.accounts, account)) {
			return;
		}
		const accounts = { ...entry.accounts };
		delete accounts[account];
		if (Object.keys(accounts).length === 0) {
			delete store[provider];
		} else {
			Object.assign(store, {
				[provider]: {
					...entry,
					...(entry.default === account
						? { default: Object.keys(accounts)[0] }
						: { default: entry.default }),
					accounts,
				},
			});
		}
		await writeStore(store, path);
	});
}

/**
 * Pin the account direct (non-pool) routes serve.
 *
 * @param provider - the provider route.
 * @param account - the account key; must exist.
 * @param path - store file path; defaults to {@link authFilePath}.
 */
export async function setDefaultAccount(
	provider: ProviderId,
	account: string,
	path = authFilePath(),
): Promise<void> {
	return serialize(path, async () => {
		const store = await loadStore(path);
		const entry = store[provider];
		if (entry !== undefined) {
			account = resolveAccount(entry, account);
		}
		if (entry === undefined || !Object.hasOwn(entry.accounts, account)) {
			throw new Error(`no ${provider} account "${account}" is logged in`);
		}
		Object.assign(store, { [provider]: { ...entry, default: account } });
		await writeStore(store, path);
	});
}

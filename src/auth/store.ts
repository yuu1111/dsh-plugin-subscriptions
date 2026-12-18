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
 * 永続化されていた旧形式のアカウントキーを、正規のアカウントキーに解決する
 *
 * @param provider - 対象のプロバイダー
 * @param account - 永続化されていたアカウントキー
 * @returns 正規のアカウントキー
 */
export async function resolveAccountKey(
	provider: ProviderId,
	account: string,
): Promise<string> {
	const entry = (await loadStore())[provider];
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
 * 1 つのプロバイダーのアカウントを、既定のアカウントを先頭にして列挙する
 *
 * @typeParam K - プロバイダー ID
 * @param provider - プロバイダーのルート
 * @returns 順序が一定のアカウントエントリー一覧（ログアウト済みなら空）
 */
export async function listAccounts<K extends ProviderId>(
	provider: K,
): Promise<AccountEntry<SessionOf<K>>[]> {
	const entry = (await loadStore())[provider];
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
 * アカウント 1 件のセッションを読み取る
 *
 * @typeParam K - プロバイダー ID
 * @param provider - プロバイダーのルート
 * @param account - アカウントキー
 * @returns 保存済みセッション
 *   存在しなければ `undefined`
 */
export async function getAccountSession<K extends ProviderId>(
	provider: K,
	account: string,
): Promise<SessionOf<K> | undefined> {
	const entry = (await loadStore())[provider];
	if (entry === undefined) {
		return undefined;
	}
	return entry.accounts[resolveAccount(entry, account)] as
		| SessionOf<K>
		| undefined;
}

/**
 * ほかのアカウントを変更せず、アカウント 1 件のセッションを書き込む
 *
 * @typeParam K - プロバイダー ID
 * @param provider - プロバイダーのルート
 * @param account - アカウントキー（{@link accountKeyOf} を参照）
 * @param session - ログインまたは更新で取得した新しいセッション
 * @throws セッションに accessToken/refreshToken/expiresAt のいずれかがない場合
 */
export async function saveAccountSession<K extends ProviderId>(
	provider: K,
	account: string,
	session: SessionOf<K>,
): Promise<void> {
	assertSessionShape(provider, account, session);
	const path = authFilePath();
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
 * アカウント 1 件のセッションを削除する（ログアウト）
 *
 * @param provider - プロバイダーのルート
 * @param account - アカウントキー
 */
export async function deleteAccountSession(
	provider: ProviderId,
	account: string,
): Promise<void> {
	await removeAccountSession(provider, account);
}

export async function deleteMatchingAccountSession<K extends ProviderId>(
	provider: K,
	account: string,
	matches: (session: SessionOf<K>) => boolean,
): Promise<boolean> {
	return removeAccountSession(provider, account, matches);
}

export async function updateMatchingAccountSession<K extends ProviderId>(
	provider: K,
	account: string,
	session: SessionOf<K>,
	matches: (current: SessionOf<K>) => boolean,
): Promise<boolean> {
	assertSessionShape(provider, account, session);
	const path = authFilePath();
	return serialize(path, async () => {
		const store = await loadStore(path);
		const entry = store[provider] as ProviderAccounts<SessionOf<K>> | undefined;
		const current =
			entry && Object.hasOwn(entry.accounts, account)
				? entry.accounts[account]
				: undefined;
		if (entry === undefined || current === undefined || !matches(current)) {
			return false;
		}
		entry.accounts[account] = session;
		await writeStore(store, path);
		return true;
	});
}

async function removeAccountSession<K extends ProviderId>(
	provider: K,
	account: string,
	matches?: (session: SessionOf<K>) => boolean,
): Promise<boolean> {
	const path = authFilePath();
	return serialize(path, async () => {
		const store = await loadStore(path);
		const entry = store[provider] as ProviderAccounts<SessionOf<K>> | undefined;
		if (entry === undefined) {
			return false;
		}
		if (matches === undefined) {
			account = resolveAccount(entry, account);
		}
		const current = Object.hasOwn(entry.accounts, account)
			? entry.accounts[account]
			: undefined;
		if (current === undefined || (matches !== undefined && !matches(current))) {
			return false;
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
		return true;
	});
}

/**
 * プールを使わない直接ルートに割り当てるアカウントを固定する
 *
 * @param provider - プロバイダーのルート
 * @param account - 存在するアカウントのキー
 */
export async function setDefaultAccount(
	provider: ProviderId,
	account: string,
): Promise<void> {
	const path = authFilePath();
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

export async function updateQwenConsole(
	account: string,
	expected: (session: SessionOf<"qwen">) => boolean,
	console: SessionOf<"qwen">["console"],
): Promise<boolean> {
	const path = authFilePath();
	return serialize(path, async () => {
		const store = await loadStore(path);
		const entry = store.qwen;
		const session = entry?.accounts[account];
		if (
			entry === undefined ||
			!Object.hasOwn(entry.accounts, account) ||
			session === undefined ||
			!expected(session)
		) {
			return false;
		}
		const { console: _previous, ...credential } = session;
		entry.accounts[account] = {
			...credential,
			...(console === undefined ? {} : { console }),
		};
		await writeStore(store, path);
		return true;
	});
}

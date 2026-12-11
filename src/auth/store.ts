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
 * 永続化されていた旧形式のアカウントキーを、正規のアカウントキーに解決する
 * Codex では、キーにもエイリアスにも一致しない参照を、一意に一致するログイン用メールアドレスまたはワークスペース ID でも解決する（{@link resolveCodexReference} を参照）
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
 * 1 つのプロバイダーのアカウントを、既定のアカウントを先頭にして列挙する
 *
 * @typeParam K - プロバイダー ID
 * @param provider - プロバイダーのルート
 * @param path - ストアファイルのパス
 *   既定値は {@link authFilePath}
 * @returns 順序が一定のアカウントエントリー一覧（ログアウト済みなら空）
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
 * アカウント 1 件のセッションを読み取る
 *
 * @typeParam K - プロバイダー ID
 * @param provider - プロバイダーのルート
 * @param account - アカウントキー
 *   既定値はプロバイダーの既定アカウント
 * @param path - ストアファイルのパス
 *   既定値は {@link authFilePath}
 * @returns 保存済みセッション
 *   存在しなければ `undefined`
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
 * ほかのアカウントを変更せず、アカウント 1 件のセッションを書き込む
 *
 * プロバイダーの最初のアカウントを既定にする
 *
 * 不正なエントリーを保存すると、以降のストア全体の読み取りが毎回失敗し、全プロバイダーの状態を取得できなくなる
 *
 * そのため、書き込む前に、読み取り時と同じ厳密さでセッションを検証する
 *
 * @typeParam K - プロバイダー ID
 * @param provider - プロバイダーのルート
 * @param account - アカウントキー（{@link accountKeyOf} を参照）
 * @param session - ログインまたは更新で取得した新しいセッション
 * @param path - ストアファイルのパス
 *   既定値は {@link authFilePath}
 * @throws セッションに accessToken/refreshToken/expiresAt のいずれかがない場合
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
 * アカウント 1 件のセッションを削除する（ログアウト）
 *
 * 既定のアカウントを削除すると、残りのうち次のアカウントに既定のバッジが移る
 *
 * @param provider - プロバイダーのルート
 * @param account - アカウントキー
 * @param path - ストアファイルのパス
 *   既定値は {@link authFilePath}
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
 * プールを使わない直接ルートに割り当てるアカウントを固定する
 *
 * @param provider - プロバイダーのルート
 * @param account - 存在するアカウントのキー
 * @param path - ストアファイルのパス
 *   既定値は {@link authFilePath}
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

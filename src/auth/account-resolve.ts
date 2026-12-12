/**
 * アカウントキーの算出と、保存済みキー・エイリアス・Codex 参照の解決
 */

import { createHash } from "node:crypto";
import { isRecord } from "../core/is-record.js";
import type { ProviderId } from "../core/provider-id.js";
import { decodeJwtPayload } from "./jwt.js";
import type {
	AntigravitySession,
	ClaudeSession,
	CodexSession,
	CopilotSession,
	GrokSession,
	ProviderAccounts,
	StoredSession,
} from "./session-types.js";

/**
 * セッションのアカウントを一意に識別する、再ログインでも変わらないキーを返す
 *
 * Codex ではワークスペースとユーザーの両方を使う（ユーザー ID がなければメールアドレス、ユーザーを識別できない旧形式のセッションではワークスペースだけを使う）
 *
 * ほかのプロバイダーでは表示用の識別情報を使い、識別情報のフィールドができる前に保存されたセッションではリフレッシュトークンのハッシュを使う
 * 同じアカウントで再ログインしてもキーは変わらないため、アカウントを追加せず既存のセッションを更新する
 *
 * ただし、ハッシュで識別した旧形式のセッションで再ログインし、新たに識別情報を取得できるようになった場合は、一度だけ重複することがある
 *
 * 重複したアカウントは設定ページに表示され、ログアウトすれば削除できる
 *
 * @param provider - プロバイダーのルート
 * @param session - キーを求めるセッション
 * @returns アカウントマップのキー
 */
export function accountKeyOf(
	provider: ProviderId,
	session: StoredSession,
): string {
	switch (provider) {
		case "codex": {
			const codex = session as CodexSession;
			const payload =
				typeof codex.idToken === "string"
					? decodeJwtPayload(codex.idToken)
					: undefined;
			const auth = claimObject(payload?.["https://api.openai.com/auth"]);
			const user = nonEmpty(auth?.chatgpt_user_id) ?? nonEmpty(auth?.user_id);
			const profile = claimObject(payload?.["https://api.openai.com/profile"]);
			const email =
				nonEmpty(codex.emailAddress) ??
				nonEmpty(payload?.email) ??
				nonEmpty(profile?.email);
			if (user === undefined && email === undefined) {
				return codex.accountId;
			}
			return JSON.stringify([
				codex.accountId,
				user === undefined ? "email" : "user",
				user ?? email?.toLowerCase(),
			]);
		}
		case "claude":
			return (
				(session as ClaudeSession).emailAddress ??
				tokenHash(session.refreshToken)
			);
		case "grok":
			return (
				(session as GrokSession).account ?? tokenHash(session.refreshToken)
			);
		case "antigravity":
			return (
				(session as AntigravitySession).account ??
				tokenHash(session.refreshToken)
			);
		case "copilot":
			return (
				(session as CopilotSession).account ?? tokenHash(session.refreshToken)
			);
	}
}

function nonEmpty(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0
		? value.trim()
		: undefined;
}

function claimObject(value: unknown): Record<string, unknown> | undefined {
	return isRecord(value) ? value : undefined;
}

/**
 * 記録済みのエイリアスだけを解決し、ワークスペース内で複数のアカウントに一致する参照は解決しない
 *
 * @param entry - プロバイダーのアカウント一覧
 * @param key - 解決するキー
 * @returns 解決後のアカウントキー
 */
export function resolveAccount(
	entry: ProviderAccounts<StoredSession>,
	key: string,
): string {
	const seen = new Set<string>();
	while (!Object.hasOwn(entry.accounts, key) && !seen.has(key)) {
		const aliases = entry.aliases;
		if (aliases === undefined || !Object.hasOwn(aliases, key)) {
			break;
		}
		const target = aliases[key];
		if (target === undefined) {
			break;
		}
		seen.add(key);
		key = target;
	}
	return key;
}

/**
 * 保存済みキーにも記録済みのエイリアスにも一致しない Codex の参照を解決する
 *
 * 設定の `account` には、ほかのプロバイダーのキーと同様にログイン時のメールアドレスを指定できる
 *
 * また、ユーザー単位のキーを導入する前にキーとして使っていたワークスペース ID だけを指定してもよい
 * 一致するアカウントが一つの場合だけ解決する
 *
 * 同じワークスペースにいるユーザーを混同しないよう、複数一致する場合は参照をそのまま返し、呼び出し元がアカウントを見つけられなかったことを報告する
 *
 * @param entry - Codex のアカウント一覧
 * @param reference - 設定などに書かれた参照
 * @returns 一意に決まれば保存済みキー、決まらなければ参照そのまま
 */
export function resolveCodexReference(
	entry: ProviderAccounts<CodexSession>,
	reference: string,
): string {
	const wanted = reference.trim().toLowerCase();
	if (wanted.length === 0) {
		return reference;
	}
	const matches = Object.entries(entry.accounts).filter(
		([, session]) =>
			session.accountId === reference.trim() || codexEmail(session) === wanted,
	);
	const [match] = matches;
	return matches.length === 1 && match !== undefined ? match[0] : reference;
}

function codexEmail(session: CodexSession): string | undefined {
	const payload =
		typeof session.idToken === "string"
			? decodeJwtPayload(session.idToken)
			: undefined;
	const profile = claimObject(payload?.["https://api.openai.com/profile"]);
	return (
		nonEmpty(session.emailAddress) ??
		nonEmpty(payload?.email) ??
		nonEmpty(profile?.email)
	)?.toLowerCase();
}

function codexUserKey(session: CodexSession): string | undefined {
	const key = accountKeyOf("codex", session);
	try {
		const tuple = JSON.parse(key) as unknown;
		return Array.isArray(tuple) && tuple[1] === "user" ? key : undefined;
	} catch {
		return undefined;
	}
}

/**
 * メールアドレスを代替キーとして使うアカウントが一意に決まる場合に、変更されないユーザーキーへ移行する
 *
 * @param entry - Codex のアカウント一覧
 * @param session - 保存するセッション
 * @returns 更新後のユーザーキー、更新対象がなければ undefined
 */
export function reconcileCodexIdentity(
	entry: ProviderAccounts<CodexSession>,
	session: CodexSession,
): string | undefined {
	const userKey = codexUserKey(session);
	const email = codexEmail(session);
	if (userKey === undefined || email === undefined) {
		return undefined;
	}
	const emailKey = JSON.stringify([session.accountId, "email", email]);
	const previous = entry.accounts[emailKey];
	if (previous === undefined || codexEmail(previous) !== email) {
		return undefined;
	}
	if (!Object.hasOwn(entry.accounts, userKey)) {
		entry.accounts[userKey] = previous;
	}
	delete entry.accounts[emailKey];
	entry.aliases = { ...entry.aliases, [emailKey]: userKey };
	for (const [alias, target] of Object.entries(entry.aliases)) {
		if (target === emailKey) {
			entry.aliases[alias] = userKey;
		}
	}
	if (entry.default === emailKey) {
		entry.default = userKey;
	}
	return userKey;
}

/**
 * ワークスペースだけで識別するキーを一度だけ移行する
 *
 * キーが衝突する場合は認証情報を破棄せず、元のエントリーを残す
 *
 * @param entry - Codex のアカウント一覧
 */
export function migrateCodex(entry: ProviderAccounts<CodexSession>): void {
	for (const [oldKey, session] of Object.entries(entry.accounts)) {
		if (oldKey !== session.accountId) {
			continue;
		}
		const key = accountKeyOf("codex", session);
		if (key === oldKey || Object.hasOwn(entry.accounts, key)) {
			continue;
		}
		entry.accounts[key] = session;
		delete entry.accounts[oldKey];
		entry.aliases = { ...entry.aliases, [oldKey]: key };
		if (entry.default === oldKey) {
			entry.default = key;
		}
	}
}

/**
 * 識別情報のフィールドを持たないセッションに使う、短く再現可能なハッシュ
 */
function tokenHash(refreshToken: string): string {
	return `token-${createHash("sha256").update(refreshToken).digest("hex").slice(0, 16)}`;
}

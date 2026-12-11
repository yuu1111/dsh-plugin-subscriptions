/**
 * 保存するサブスクリプションセッションの型と型ガード
 */

import { isRecord } from "../core/is-record.js";
import type { ProviderId } from "../core/provider-id.js";

/**
 * 保存済みの ChatGPT/Codex サブスクリプションセッション
 */
export interface CodexSession {
	accessToken: string;
	refreshToken: string;
	// Epoch milliseconds at which the access token expires.
	expiresAt: number;
	// `chatgpt_account_id` claim from the id token; sent as the `chatgpt-account-id` header.
	accountId: string;
	idToken?: string;
	// User email from the id token, when the token carried it.
	emailAddress?: string;
	// `chatgpt_plan_type` claim from the id token (e.g. `plus`, `pro`), when present.
	planType?: string;
}

/**
 * 保存済みの Claude Pro/Max サブスクリプションセッション
 */
export interface ClaudeSession {
	accessToken: string;
	refreshToken: string;
	// Epoch milliseconds at which the access token expires.
	expiresAt: number;
	// Scope string the tokens were issued with; echoed on refresh.
	scopes: string;
	emailAddress?: string;
	subscriptionType?: string;

	// True when this account was imported from Claude Code's own credential
	// store (Keychain/file): only bound accounts sync refreshes back to it.
	keychainBound?: boolean;
}

/**
 * 保存済みの Grok（X Premium / xAI）サブスクリプションセッション
 */
export interface GrokSession {
	accessToken: string;
	refreshToken: string;
	// Epoch milliseconds at which the access token expires.
	expiresAt: number;
	// Token endpoint from OIDC discovery; retained for refreshes.
	tokenEndpoint: string;
	scopes?: string;
	// Display account: email, username, or subject claim from the id token.
	account?: string;
}

/**
 * 保存済みの GitHub Copilot サブスクリプションセッション
 *
 * 発行段階の異なる 2 種類のトークンを使う
 * デバイスフローで取得した長寿命の GitHub OAuth トークンは `refreshToken` に保存し、そのトークンと交換した短寿命（約 30 分）の Copilot API トークンは `accessToken` に保存する
 * したがって「更新」は OAuth グラントではなく、`copilot_internal/v2/token` での再交換を指す
 */
export interface CopilotSession {
	// Copilot API token; sent as the bearer on api.githubcopilot.com.
	accessToken: string;
	// Long-lived GitHub OAuth token from the device flow.
	refreshToken: string;
	// Epoch milliseconds at which the Copilot API token expires.
	expiresAt: number;
	// GitHub login name, for the status display.
	account?: string;
}

/**
 * Antigravity v1internal API で使う保存済みの Google OAuth セッション
 */
export interface AntigravitySession {
	accessToken: string;
	refreshToken: string;
	// Epoch milliseconds at which the Google access token expires.
	expiresAt: number;
	// Cloud AI Companion project required by Antigravity request envelopes.
	projectId: string;
	// Google account email, for the status display.
	account?: string;
	// Subscription tier observed during project discovery.
	plan?: string;
	// Granted Google OAuth scopes, when the token endpoint returned them.
	scopes?: string;
}

/**
 * 1 つのプロバイダーのアカウント情報
 *
 * アカウントキーからセッションへの対応と、既定のアカウントを保持する
 *
 * @typeParam S - アカウントごとに保存するセッションの型
 */
export interface ProviderAccounts<S> {
	// Key of the account direct (non-pool) routes serve; the first login wins.
	default?: string;
	accounts: Record<string, S>;
	// Old keys remain bound to their migrated account, never a workspace sibling.
	aliases?: Record<string, string>;
}

/**
 * 永続化する認証ストアの構造
 *
 * プロバイダーごとにアカウントを保持する
 */
export interface SessionMap {
	codex?: ProviderAccounts<CodexSession>;
	claude?: ProviderAccounts<ClaudeSession>;
	grok?: ProviderAccounts<GrokSession>;
	copilot?: ProviderAccounts<CopilotSession>;
	antigravity?: ProviderAccounts<AntigravitySession>;
}

/**
 * プロバイダーに依存しない共通処理で扱う、任意の保存済みセッション
 */
export type StoredSession =
	| CodexSession
	| ClaudeSession
	| GrokSession
	| CopilotSession
	| AntigravitySession;

/**
 * 1 つのプロバイダーが保存するセッションの型
 *
 * @typeParam K - プロバイダー ID
 */
export type SessionOf<K extends ProviderId> = NonNullable<
	SessionMap[K]
>["accounts"][string];

/**
 * {@link listAccounts} が返すアカウントエントリー 1 件（既定のアカウントが先頭）
 *
 * @typeParam S - セッションの型
 */
export interface AccountEntry<S> {
	key: string;
	session: S;
}

/**
 * セッションが Codex のものか判定する
 *
 * @param session - 判定する保存済みセッション
 * @returns Codex セッションなら true
 */
export function isCodexSession(
	session: StoredSession,
): session is CodexSession {
	return "accountId" in session;
}

/**
 * 保存済みセッションに必須のフィールド（空でないトークン）を値が持つか判定する
 *
 * @param value - 判定する値
 * @returns 保存済みセッションの形なら true
 */
export function isValidSessionShape(value: unknown): value is StoredSession {
	if (!isRecord(value)) {
		return false;
	}
	const entry = value;
	return (
		typeof entry.accessToken === "string" &&
		entry.accessToken.length > 0 &&
		typeof entry.refreshToken === "string" &&
		entry.refreshToken.length > 0 &&
		typeof entry.expiresAt === "number" &&
		Number.isFinite(entry.expiresAt)
	);
}

/**
 * 永続化するセッションが、すべてのセッションに必須のフィールドを持つか検証する
 *
 * @param provider - プロバイダー ID
 * @param account - アカウントキー
 * @param value - 検証する値
 * @returns 値を返さず、不正なら例外を投げる
 */
export function assertSessionShape(
	provider: ProviderId,
	account: string,
	value: unknown,
): asserts value is StoredSession {
	if (typeof value !== "object" || value === null) {
		throw new Error(
			`subscriptions auth store: entry "${provider}/${account}" is not an object; fix or delete the store file`,
		);
	}
	const entry: Record<string, unknown> = isRecord(value) ? value : {};
	if (
		typeof entry.accessToken !== "string" ||
		entry.accessToken.length === 0 ||
		typeof entry.refreshToken !== "string" ||
		entry.refreshToken.length === 0 ||
		typeof entry.expiresAt !== "number" ||
		!Number.isFinite(entry.expiresAt)
	) {
		throw new Error(
			`subscriptions auth store: entry "${provider}/${account}" is missing accessToken/refreshToken/expiresAt; fix or delete the store file`,
		);
	}
	if (
		provider === "antigravity" &&
		(typeof entry.projectId !== "string" || entry.projectId.length === 0)
	) {
		throw new Error(
			'subscriptions auth store: entry "antigravity" is missing projectId; log out and complete Antigravity login again',
		);
	}
}

/**
 * 保存するサブスクリプションセッションの型と型ガード
 */

import { isRecord } from "../core/is-record.js";
import type { ProviderId } from "../core/provider-id.js";

/**
 * Stored ChatGPT/Codex subscription session.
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
 * Stored Claude Pro/Max subscription session.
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
 * Stored Grok (X Premium / xAI) subscription session.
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
 * Stored GitHub Copilot subscription session. Two token generations are at
 * play: the long-lived GitHub OAuth token from the device flow is kept in
 * `refreshToken`, and `accessToken` carries the short-lived (~30 minutes)
 * Copilot API token exchanged from it. A "refresh" is therefore a fresh
 * exchange against `copilot_internal/v2/token`, not an OAuth grant.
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
 * Stored Google OAuth session for the Antigravity v1internal API.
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
 * One provider's accounts: account key → session, plus the default account.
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
 * The durable store shape: per provider, its accounts.
 */
export interface SessionMap {
	codex?: ProviderAccounts<CodexSession>;
	claude?: ProviderAccounts<ClaudeSession>;
	grok?: ProviderAccounts<GrokSession>;
	copilot?: ProviderAccounts<CopilotSession>;
	antigravity?: ProviderAccounts<AntigravitySession>;
}

/**
 * Any stored session, for provider-agnostic plumbing.
 */
export type StoredSession =
	| CodexSession
	| ClaudeSession
	| GrokSession
	| CopilotSession
	| AntigravitySession;

/**
 * The session type one provider stores.
 *
 * @typeParam K - プロバイダー ID
 */
export type SessionOf<K extends ProviderId> = NonNullable<
	SessionMap[K]
>["accounts"][string];

/**
 * One account entry as returned by {@link listAccounts} (default first).
 *
 * @typeParam S - セッションの型
 */
export interface AccountEntry<S> {
	key: string;
	session: S;
}

/**
 * Whether a session is a Codex session.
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
 * Whether a value carries the fields every stored session needs (non-empty tokens).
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
 * Check that one durable session carries the fields every session needs.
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

import { isRecord } from "../core/is-record.js";
import type { ProviderId } from "../core/provider-id.js";
import { isEcPrivateJwk } from "../providers/google-ai-ultra/dpop.js";
import type { GoogleAiUltraSession } from "../providers/google-ai-ultra/session.js";

/**
 * 保存済みの ChatGPT/Codex サブスクリプションセッション
 */
export interface CodexSession {
	accessToken: string;
	refreshToken: string;
	expiresAt: number;
	accountId: string;
	idToken?: string;
	emailAddress?: string;
	planType?: string;
}

/**
 * 保存済みの Claude Pro/Max サブスクリプションセッション
 */
export interface ClaudeSession {
	accessToken: string;
	refreshToken: string;
	expiresAt: number;
	scopes: string;
	emailAddress?: string;
	subscriptionType?: string;

	keychainBound?: boolean;
}

/**
 * 保存済みの Grok（X Premium / xAI）サブスクリプションセッション
 */
export interface GrokSession {
	accessToken: string;
	refreshToken: string;
	expiresAt: number;
	tokenEndpoint: string;
	scopes?: string;
	account?: string;
}

/**
 * 保存済みの GitHub Copilot サブスクリプションセッション
 */
export interface CopilotSession {
	accessToken: string;
	refreshToken: string;
	expiresAt: number;
	account?: string;
}

/**
 * Antigravity v1internal API で使う保存済みの Google OAuth セッション
 */
export interface AntigravitySession {
	accessToken: string;
	refreshToken: string;
	expiresAt: number;
	projectId: string;
	account?: string;
	plan?: string;
	scopes?: string;
}

/**
 * 1 つのプロバイダーのアカウント情報
 *
 * @typeParam S - アカウントごとに保存するセッションの型
 */
export interface ProviderAccounts<S> {
	default?: string;
	accounts: Record<string, S>;
	aliases?: Record<string, string>;
}

/**
 * 永続化する認証ストアの構造
 */
export interface KimiSession {
	accessToken: string;
	refreshToken: string;
	expiresAt: number;
	account?: string;
}

export interface QwenSession {
	accessToken: string;
	refreshToken: string;
	expiresAt: number;
	account?: string;
	plan?: string;
	baseURL?: string;
	console?: {
		accessToken: string;
		refreshToken?: string;
		expiresAt: number;
		cliAccessToken?: string;
		user?: string;
	};
}

export interface GlmSession {
	accessToken: string;
	refreshToken: string;
	expiresAt: number;
	station: "bigmodel" | "zai";
	account?: string;
}

export interface SessionMap {
	codex?: ProviderAccounts<CodexSession>;
	claude?: ProviderAccounts<ClaudeSession>;
	grok?: ProviderAccounts<GrokSession>;
	copilot?: ProviderAccounts<CopilotSession>;
	antigravity?: ProviderAccounts<AntigravitySession>;
	"google-ai-ultra"?: ProviderAccounts<GoogleAiUltraSession>;
	kimi?: ProviderAccounts<KimiSession>;
	glm?: ProviderAccounts<GlmSession>;
	qwen?: ProviderAccounts<QwenSession>;
}

/**
 * プロバイダーに依存しない共通処理で扱う、任意の保存済みセッション
 */
export type StoredSession =
	| CodexSession
	| ClaudeSession
	| GrokSession
	| CopilotSession
	| AntigravitySession
	| GoogleAiUltraSession
	| KimiSession
	| GlmSession
	| QwenSession;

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
	if (
		provider === "google-ai-ultra" &&
		(typeof entry.clientId !== "string" ||
			!entry.clientId ||
			typeof entry.sub !== "string" ||
			!entry.sub ||
			typeof entry.scopes !== "string" ||
			!isEcPrivateJwk(entry.dpopKey))
	) {
		throw new Error(
			"subscriptions auth store: invalid Google AI Ultra grant; sign in again with the approved client",
		);
	}
}

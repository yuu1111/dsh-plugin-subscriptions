import {
	ANTIGRAVITY_DEFAULT_CLIENT_ID,
	ANTIGRAVITY_DEFAULT_CLIENT_SECRET,
} from "./oauth-client.js";

/**
 * Google OAuth の認可エンドポイント
 */
export const ANTIGRAVITY_AUTHORIZE_URL =
	"https://accounts.google.com/o/oauth2/v2/auth";

/**
 * Google OAuth のトークンエンドポイント
 */
export const ANTIGRAVITY_TOKEN_URL = "https://oauth2.googleapis.com/token";

/**
 * Google のユーザー情報エンドポイント
 */
export const ANTIGRAVITY_USERINFO_URL =
	"https://www.googleapis.com/oauth2/v2/userinfo";

/**
 * Antigravity API の既定のベース URL
 */
export const ANTIGRAVITY_DEFAULT_BASE_URL =
	"https://daily-cloudcode-pa.googleapis.com";

/**
 * Antigravity API の本番のベース URL
 */
export const ANTIGRAVITY_PROD_BASE_URL = "https://cloudcode-pa.googleapis.com";

/**
 * CLI 系カタログの指紋で、upstream PR #182 の Argon discovery が使う値
 */
export const ANTIGRAVITY_DEFAULT_USER_AGENT = `antigravity/cli/1.3.4 (aidev_client; ${process.platform}; ${process.arch})`;

/**
 * 期限切れの何ミリ秒前にトークンを更新するか
 */
export const ANTIGRAVITY_PREEMPT_MS = 5 * 60_000;

/**
 * Antigravity モデルの既定のコンテキストウィンドウ
 */
export const ANTIGRAVITY_CONTEXT_WINDOW = 1_024_000;

/**
 * ローカルの参照クライアントで使われる Antigravity 用の OAuth スコープ
 *
 * Gemini CLI 用とは異なる
 */
export const ANTIGRAVITY_SCOPES = [
	"openid",
	"https://www.googleapis.com/auth/cloud-platform",
	"https://www.googleapis.com/auth/userinfo.email",
	"https://www.googleapis.com/auth/userinfo.profile",
	"https://www.googleapis.com/auth/cclog",
	"https://www.googleapis.com/auth/experimentsandconfigs",
] as const;

/**
 * OAuth クライアント設定
 *
 * クライアントを明示した場合は、同梱のデスクトップクライアントより優先する
 */
export interface AntigravityOAuthConfig {
	clientId: string;
	clientSecret?: string;
}

/**
 * 実行時に使うエンドポイントの設定
 */
export interface AntigravityRuntimeConfig {
	// Pin one origin; omitted uses daily with production fallback on endpoint failures.
	baseURL?: string;
	userAgent?: string;
	// Activate an eligible account when loadCodeAssist has no project yet.
	onboard?: boolean;
}

/**
 * プラグイン設定、環境変数、公開されている既定のデスクトップクライアントの順に、クライアント ID とシークレットを決める
 *
 * @param config - 指定されたクライアント設定
 * @returns 解決済みの OAuth クライアント設定
 */
export function resolveAntigravityOAuthConfig(
	config?: Partial<AntigravityOAuthConfig>,
): AntigravityOAuthConfig {
	const configuredId = config?.clientId?.trim();
	const configuredSecret = config?.clientSecret?.trim();
	const environmentId = process.env.ANTIGRAVITY_CLIENT_ID?.trim();
	const environmentSecret = process.env.ANTIGRAVITY_CLIENT_SECRET?.trim();
	if (configuredId) {
		// A custom PKCE-only client must never inherit a different client's secret.
		return {
			clientId: configuredId,
			...(configuredSecret ? { clientSecret: configuredSecret } : {}),
		};
	}
	if (configuredSecret) {
		throw new Error(
			"config.antigravity.clientSecret requires config.antigravity.clientId",
		);
	}
	if (environmentId) {
		return {
			clientId: environmentId,
			...(environmentSecret ? { clientSecret: environmentSecret } : {}),
		};
	}
	if (environmentSecret) {
		throw new Error("ANTIGRAVITY_CLIENT_SECRET requires ANTIGRAVITY_CLIENT_ID");
	}
	return {
		clientId: ANTIGRAVITY_DEFAULT_CLIENT_ID,
		clientSecret: ANTIGRAVITY_DEFAULT_CLIENT_SECRET,
	};
}

/**
 * 設定された API のオリジンを正規化し、パスや認証情報を含む場合は拒否する
 *
 * @param value - 設定されたベース URL
 * @returns 正規化したオリジン
 */
export function antigravityBaseURL(value?: string): string {
	const parsed = new URL(value?.trim() || ANTIGRAVITY_DEFAULT_BASE_URL);
	if (
		parsed.protocol !== "https:" ||
		parsed.username.length > 0 ||
		parsed.password.length > 0
	) {
		throw new Error(
			"config.antigravity.baseURL must be an HTTPS origin without credentials",
		);
	}
	if (
		parsed.pathname !== "/" ||
		parsed.search.length > 0 ||
		parsed.hash.length > 0
	) {
		throw new Error(
			"config.antigravity.baseURL must not contain a path, query, or fragment",
		);
	}
	return parsed.origin;
}

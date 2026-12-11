import type { FlowSpec } from "../../auth/oauth-flow.js";
import type { ClaudeSession } from "../../auth/session-types.js";
import { proxiedFetch } from "../../core/http.js";
import { isRecord } from "../../core/is-record.js";
import {
	OAuthEndpointError,
	oauthEndpointError,
} from "../../core/oauth-error.js";
import {
	CLAUDE_AUTHORIZE_URL,
	CLAUDE_CALLBACK_PATH,
	CLAUDE_CLIENT_ID,
	CLAUDE_PROFILE_URL,
	CLAUDE_SCOPE,
	CLAUDE_TOKEN_URL,
} from "./constants.js";

/**
 * OAuth フローエンジンに渡す Claude 固有の固定設定
 */
export const claudeFlow: FlowSpec = {
	callbackPath: CLAUDE_CALLBACK_PATH,
	// The redirect URI embeds the port, so it must be an ephemeral one.
	listen: { host: "localhost", ports: [0] },
	buildAuthorizeUrl({ redirectUri, state, pkce }) {
		const params = new URLSearchParams({
			code: "true",
			client_id: CLAUDE_CLIENT_ID,
			response_type: "code",
			redirect_uri: redirectUri,
			scope: CLAUDE_SCOPE,
			code_challenge: pkce.challenge,
			code_challenge_method: "S256",
			state,
		});
		return `${CLAUDE_AUTHORIZE_URL}?${params.toString()}`;
	},
};

/** トークンエンドポイントの応答形式（使用する部分のみ） */
interface ClaudeTokenResponse {
	access_token?: string;
	refresh_token?: string;
	expires_in?: number;
	scope?: string;
}

/** 想定した型で返されたトークンのフィールドだけを残す */
function parseTokenResponse(value: unknown): ClaudeTokenResponse {
	if (!isRecord(value)) {
		return {};
	}
	return {
		...(typeof value.access_token === "string"
			? { access_token: value.access_token }
			: {}),
		...(typeof value.refresh_token === "string"
			? { refresh_token: value.refresh_token }
			: {}),
		...(typeof value.expires_in === "number"
			? { expires_in: value.expires_in }
			: {}),
		...(typeof value.scope === "string" ? { scope: value.scope } : {}),
	};
}

/**
 * アカウントのプロフィールは取得できるときだけ使う
 *
 * 取得できなくてもログインは失敗させない
 */
async function fetchClaudeProfile(
	accessToken: string,
): Promise<Pick<ClaudeSession, "emailAddress" | "subscriptionType">> {
	try {
		const response = await proxiedFetch(CLAUDE_PROFILE_URL, {
			headers: { authorization: `Bearer ${accessToken}` },
		});
		if (!response.ok) {
			return {};
		}
		const profile: unknown = await response.json();
		if (!isRecord(profile)) {
			return {};
		}
		const account = isRecord(profile.account) ? profile.account : {};
		const email =
			profile.emailAddress ??
			profile.email ??
			account.email_address ??
			account.email;
		const subscription =
			profile.subscriptionType ??
			profile.subscription_type ??
			account.subscription_type;
		return {
			...(typeof email === "string" && email.length > 0
				? { emailAddress: email }
				: {}),
			...(typeof subscription === "string" && subscription.length > 0
				? { subscriptionType: subscription }
				: {}),
		};
	} catch {
		// Profile lookup is decorative; only the token exchange owns login success.
		return {};
	}
}

/** トークン応答からセッションを組み立てる */
async function claudeSession(
	tokens: ClaudeTokenResponse,
	fallbackRefreshToken: string | undefined,
	withProfile: boolean,
): Promise<ClaudeSession> {
	if (
		typeof tokens.access_token !== "string" ||
		tokens.access_token.length === 0
	) {
		throw new Error("claude token endpoint returned no access token");
	}
	const refreshToken = tokens.refresh_token ?? fallbackRefreshToken;
	if (refreshToken === undefined) {
		throw new Error("claude token endpoint returned no refresh token");
	}
	if (typeof tokens.expires_in !== "number" || tokens.expires_in <= 0) {
		throw new Error("claude token endpoint returned no usable expiry");
	}
	const profile = withProfile
		? await fetchClaudeProfile(tokens.access_token)
		: {};
	return {
		accessToken: tokens.access_token,
		refreshToken,
		expiresAt: Date.now() + tokens.expires_in * 1000,
		scopes: tokens.scope ?? CLAUDE_SCOPE,
		...profile,
	};
}

/**
 * 認可コードを Claude のセッションに交換する（グラントは JSON 形式）
 *
 * @param code - コールバックで受け取った認可コード
 * @param verifier - この認可リクエスト用に生成した PKCE 検証子
 * @param redirectUri - この認可リクエストのリダイレクト URI
 * @param state - この認可リクエストの state（トークンエンドポイントにも渡す）
 * @returns 保存するセッション
 */
export async function exchangeClaudeCode(
	code: string,
	verifier: string,
	redirectUri: string,
	state: string,
): Promise<ClaudeSession> {
	const response = await proxiedFetch(CLAUDE_TOKEN_URL, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			grant_type: "authorization_code",
			code,
			redirect_uri: redirectUri,
			client_id: CLAUDE_CLIENT_ID,
			code_verifier: verifier,
			state,
		}),
	});
	if (!response.ok) {
		throw await oauthEndpointError(response, "claude");
	}
	return claudeSession(
		parseTokenResponse(await response.json()),
		undefined,
		true,
	);
}

/**
 * Claude のセッションを更新する（発行時のスコープを JSON 形式のグラントで送り返す）
 *
 * @param session - 保存済みのセッション
 * @returns 保存する更新後のセッション
 */
export async function refreshClaude(
	session: ClaudeSession,
): Promise<ClaudeSession> {
	const response = await proxiedFetch(CLAUDE_TOKEN_URL, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			grant_type: "refresh_token",
			refresh_token: session.refreshToken,
			client_id: CLAUDE_CLIENT_ID,
			scope: session.scopes,
		}),
	});
	if (!response.ok) {
		throw await oauthEndpointError(response, "claude");
	}
	const next = await claudeSession(
		parseTokenResponse(await response.json()),
		session.refreshToken,
		false,
	);
	return {
		...next,
		...(session.emailAddress === undefined
			? {}
			: { emailAddress: session.emailAddress }),
		...(session.subscriptionType === undefined
			? {}
			: { subscriptionType: session.subscriptionType }),
	};
}

/**
 * Claude のセッション更新に失敗し、再ログインが必要かを判定する
 *
 * @param error - 更新時に送出されたエラー
 * @returns 再ログイン以外に復旧手段がなければ true
 */
export function isClaudePermanentRefreshError(error: unknown): boolean {
	return (
		error instanceof OAuthEndpointError &&
		(error.oauthCode === "invalid_grant" || error.oauthCode === "invalid_token")
	);
}

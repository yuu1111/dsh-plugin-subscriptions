import type { DeviceFlowSpec } from "../../auth/device-flow.js";
import type { CopilotSession } from "../../auth/session-types.js";
import type { FetchFn } from "../../core/async.js";
import { proxiedFetch } from "../../core/http.js";
import { isRecord } from "../../core/is-record.js";
import {
	OAuthEndpointError,
	oauthEndpointError,
} from "../../core/oauth-error.js";
import {
	COPILOT_CLIENT_ID,
	COPILOT_DEVICE_CODE_URL,
	COPILOT_DEVICE_TOKEN_URL,
	COPILOT_SCOPE,
	COPILOT_TOKEN_URL,
	GITHUB_USER_URL,
} from "./constants.js";
import { copilotHeaders } from "./headers.js";
import { latestVsCodeVersion } from "./vscode-version.js";

/**
 * 認証コントローラーの DeviceFlowManager に渡すデバイスフローの設定
 *
 * @returns 1 回の試行に使うフロー仕様
 */
export function copilotDeviceFlow(): DeviceFlowSpec {
	return {
		clientId: COPILOT_CLIENT_ID,
		scope: COPILOT_SCOPE,
		deviceCodeUrl: COPILOT_DEVICE_CODE_URL,
		tokenUrl: COPILOT_DEVICE_TOKEN_URL,
	};
}

/** Copilot のトークン交換の応答形式（使用する部分のみ） */
interface CopilotTokenWire {
	token?: string;
	// Epoch SECONDS at which the Copilot API token expires.
	expires_at?: number;
}

/** セッションのうち、トークン交換で新たに得た Copilot API トークンに関する部分 */
interface CopilotTokenPair {
	accessToken: string;
	expiresAt: number;
}

/**
 * 有効期間の長い GitHub OAuth トークンを、有効期間の短い Copilot API トークンに交換する
 * 401 または 403 は、GitHub トークンが失効したか、アカウントの Copilot サブスクリプションが
 * 失われたことを示す
 *
 * 一時的な失敗ではないため、再ログインが必要になる
 *
 * @param githubToken - デバイスフローで取得した GitHub OAuth トークン
 * @param fetchFn - fetch の実装（テストで差し替え可能）
 * @returns Copilot API トークンとその有効期限
 */
export async function exchangeCopilotToken(
	githubToken: string,
	fetchFn: FetchFn = proxiedFetch,
): Promise<CopilotTokenPair> {
	const response = await fetchFn(COPILOT_TOKEN_URL, {
		headers: {
			authorization: `Bearer ${githubToken}`,
			accept: "application/json",
			...copilotHeaders(false, await latestVsCodeVersion(fetchFn)),
		},
	});
	if (!response.ok) {
		throw await oauthEndpointError(response, "copilot");
	}
	const body: unknown = await response.json();
	const wire: CopilotTokenWire = isRecord(body)
		? {
				...(typeof body.token === "string" ? { token: body.token } : {}),
				...(typeof body.expires_at === "number"
					? { expires_at: body.expires_at }
					: {}),
			}
		: {};
	if (wire.token === undefined || wire.token.length === 0) {
		throw new Error("copilot token endpoint returned no token");
	}
	return {
		accessToken: wire.token,
		// A missing expiry falls back to a conservative 25 minutes (the tokens
		// typically live ~30).
		expiresAt:
			typeof wire.expires_at === "number" && wire.expires_at > 0
				? wire.expires_at * 1000
				: Date.now() + 25 * 60_000,
	};
}

/**
 * GitHub トークンを Copilot API トークンに交換して、デバイスフローでのログインを完了する
 * ステータス表示に使う GitHub ログイン名も取得する
 *
 * @param githubToken - デバイスフローで取得した GitHub OAuth トークン
 * @param fetchFn - fetch の実装（テストで差し替え可能）
 * @returns 保存するセッション
 */
export async function completeCopilotLogin(
	githubToken: string,
	fetchFn: FetchFn = proxiedFetch,
): Promise<CopilotSession> {
	const pair = await exchangeCopilotToken(githubToken, fetchFn);
	let account: string | undefined;
	try {
		const response = await fetchFn(GITHUB_USER_URL, {
			headers: {
				authorization: `Bearer ${githubToken}`,
				accept: "application/json",
				// api.github.com only demands a user agent; no editor disguise needed.
				"user-agent": "GitHubCopilotChat/0.35.0",
			},
		});
		if (response.ok) {
			const profile: unknown = await response.json();
			if (
				isRecord(profile) &&
				typeof profile.login === "string" &&
				profile.login.length > 0
			) {
				account = profile.login;
			}
		}
	} catch {
		// A profile lookup failure must not fail the login; the session works without a display name.
	}
	return {
		accessToken: pair.accessToken,
		refreshToken: githubToken,
		expiresAt: pair.expiresAt,
		...(account === undefined ? {} : { account }),
	};
}

/**
 * 有効期間の長い GitHub トークンを再交換し、新しい Copilot API トークンでセッションを更新する
 *
 * @param session - 保存済みのセッション
 * @param fetchFn - fetch の実装（テストで差し替え可能）
 * @returns 保存する更新後のセッション
 */
export async function refreshCopilot(
	session: CopilotSession,
	fetchFn: FetchFn = proxiedFetch,
): Promise<CopilotSession> {
	const pair = await exchangeCopilotToken(session.refreshToken, fetchFn);
	return {
		accessToken: pair.accessToken,
		refreshToken: session.refreshToken,
		expiresAt: pair.expiresAt,
		...(session.account === undefined ? {} : { account: session.account }),
	};
}

/**
 * Copilot のセッション更新に失敗し、再ログインが必要かを判定する
 *
 * @param error - 更新時に送出されたエラー
 * @returns GitHub トークンの失効やサブスクリプションの喪失により、再ログイン以外に復旧手段がなければ true
 */
export function isCopilotPermanentRefreshError(error: unknown): boolean {
	return (
		error instanceof OAuthEndpointError &&
		(error.status === 401 || error.status === 403)
	);
}

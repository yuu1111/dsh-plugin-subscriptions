import { decodeJwtPayload } from "../../auth/jwt.js";
import type { FlowSpec } from "../../auth/oauth-flow.js";
import type { GrokSession } from "../../auth/session-types.js";
import { proxiedFetch } from "../../core/http.js";
import { isRecord } from "../../core/is-record.js";
import {
	OAuthEndpointError,
	oauthEndpointError,
} from "../../core/oauth-error.js";
import {
	GROK_CALLBACK_PATH,
	GROK_CLIENT_ID,
	GROK_DISCOVERY_URL,
	GROK_SCOPE,
} from "./constants.js";

/**
 * ディスカバリーで取得した xAI 認可サーバーの OIDC エンドポイント
 */
export interface GrokDiscovery {
	authorizationEndpoint: string;
	tokenEndpoint: string;
}

/**
 * ディスカバリーで取得した URL は x.ai またはそのサブドメインの HTTPS に限る
 *
 * それ以外なら悪意のあるディスカバリー文書とみなす
 */
function assertXaiEndpoint(url: string, field: string): string {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch (error) {
		throw new Error(`grok OIDC discovery returned an invalid ${field}`, {
			cause: error,
		});
	}
	if (
		parsed.protocol !== "https:" ||
		(parsed.hostname !== "x.ai" && !parsed.hostname.endsWith(".x.ai"))
	) {
		throw new Error(`grok OIDC discovery returned a non-x.ai ${field}: ${url}`);
	}
	return url;
}

let discoveryCache: GrokDiscovery | undefined;

/**
 * xAI の OIDC エンドポイントを解決する
 *
 * 取得結果は初回からキャッシュする
 *
 * @returns 検証済みの認可エンドポイントとトークンエンドポイント
 */
export async function grokDiscovery(): Promise<GrokDiscovery> {
	if (discoveryCache !== undefined) {
		return discoveryCache;
	}
	const response = await proxiedFetch(GROK_DISCOVERY_URL);
	if (!response.ok) {
		throw await oauthEndpointError(response, "grok OIDC discovery");
	}
	const document: unknown = await response.json();
	if (
		!isRecord(document) ||
		typeof document.authorization_endpoint !== "string" ||
		typeof document.token_endpoint !== "string"
	) {
		throw new Error("grok OIDC discovery document is missing endpoints");
	}
	discoveryCache = {
		authorizationEndpoint: assertXaiEndpoint(
			document.authorization_endpoint,
			"authorization_endpoint",
		),
		tokenEndpoint: assertXaiEndpoint(document.token_endpoint, "token_endpoint"),
	};
	return discoveryCache;
}

/**
 * OAuth フローエンジンに渡す Grok 固有の設定を組み立てる
 * 認可 URL を OIDC ディスカバリーで取得するため、非同期で処理する
 *
 * @returns 1 回の認可リクエストに使うフロー仕様
 */
export async function grokFlow(): Promise<FlowSpec> {
	const discovery = await grokDiscovery();
	return {
		callbackPath: GROK_CALLBACK_PATH,
		listen: { host: "127.0.0.1", ports: [56121] },
		buildAuthorizeUrl({ redirectUri, state, pkce, nonce }) {
			const params = new URLSearchParams({
				response_type: "code",
				client_id: GROK_CLIENT_ID,
				redirect_uri: redirectUri,
				scope: GROK_SCOPE,
				code_challenge: pkce.challenge,
				code_challenge_method: "S256",
				state,
				nonce,
				plan: "generic",
				referrer: "dsh-plugin-subscriptions",
			});
			return `${discovery.authorizationEndpoint}?${params.toString()}`;
		},
	};
}

/**
 * トークンエンドポイントの応答形式（使用する部分のみ）
 */
interface GrokTokenResponse {
	access_token?: string;
	refresh_token?: string;
	expires_in?: number;
	id_token?: string;
	scope?: string;
}

/**
 * 想定した型で返されたトークンのフィールドだけを残す
 */
function parseTokenResponse(value: unknown): GrokTokenResponse {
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
		...(typeof value.id_token === "string" ? { id_token: value.id_token } : {}),
		...(typeof value.scope === "string" ? { scope: value.scope } : {}),
	};
}

/**
 * xAI が OAuth アクセストークンに付ける数値の `tier` クレームの表示名
 * `prod_auth.SubscriptionTier` は proto の列挙型で、対応表は grok-build の `jwt_tier_claim` と同じ
 * 将来追加されるプランも空欄にしないよう、未知の値は数値をそのまま表示する
 */
const GROK_TIER_NAMES: Record<number, string> = {
	0: "Free",
	1: "SuperGrok",
	2: "X Basic",
	3: "X Premium",
	4: "X Premium+",
	5: "SuperGrok Heavy",
	6: "SuperGrok Lite",
	7: "SuperGrok Plus",
};

/**
 * Grok のアクセストークンの `tier` クレームに含まれるサブスクリプションのプラン
 * ほかのクレームを読み取るときと同様、検証は行わない
 *
 * @param accessToken - 保存済みのアクセストークン
 * @returns プランの表示名
 *   クレームがなければ undefined
 */
export function grokTierName(accessToken: string): string | undefined {
	const tier = decodeJwtPayload(accessToken)?.tier;
	if (typeof tier !== "number" || !Number.isInteger(tier)) {
		return undefined;
	}
	return GROK_TIER_NAMES[tier] ?? String(tier);
}

/**
 * ID トークンのクレームから表示用のアカウントを選ぶ
 */
function grokAccount(idToken: string | undefined): string | undefined {
	const payload = idToken === undefined ? undefined : decodeJwtPayload(idToken);
	const claim =
		payload?.email ??
		payload?.preferred_username ??
		payload?.name ??
		payload?.sub;
	return typeof claim === "string" && claim.length > 0 ? claim : undefined;
}

/**
 * トークン応答からセッションを組み立てる
 */
function grokSession(
	tokens: GrokTokenResponse,
	tokenEndpoint: string,
	fallbackRefreshToken?: string,
): GrokSession {
	if (
		typeof tokens.access_token !== "string" ||
		tokens.access_token.length === 0
	) {
		throw new Error("grok token endpoint returned no access token");
	}
	const refreshToken = tokens.refresh_token ?? fallbackRefreshToken;
	if (refreshToken === undefined) {
		throw new Error("grok token endpoint returned no refresh token");
	}
	if (typeof tokens.expires_in !== "number" || tokens.expires_in <= 0) {
		throw new Error("grok token endpoint returned no usable expiry");
	}
	const account = grokAccount(tokens.id_token);
	return {
		accessToken: tokens.access_token,
		refreshToken,
		expiresAt: Date.now() + tokens.expires_in * 1000,
		tokenEndpoint,
		...(typeof tokens.scope === "string" ? { scopes: tokens.scope } : {}),
		...(account === undefined ? {} : { account }),
	};
}

/**
 * 認可コードを Grok のセッションに交換する
 *
 * xAI のフローに従い、PKCE の検証子に加えて
 * チャレンジも送り返す（グラントはフォームエンコード形式）
 *
 * この処理で 403 が返った場合、X の契約プランに API の OAuth 利用資格がない
 *
 * @param code - コールバックで受け取った認可コード
 * @param verifier - この認可リクエスト用に生成した PKCE 検証子
 * @param redirectUri - この認可リクエストのリダイレクト URI
 * @param challenge - 認可リクエストで送った PKCE チャレンジ
 * @returns 保存するセッション
 */
export async function exchangeGrokCode(
	code: string,
	verifier: string,
	redirectUri: string,
	challenge: string,
): Promise<GrokSession> {
	const discovery = await grokDiscovery();
	const response = await proxiedFetch(discovery.tokenEndpoint, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "authorization_code",
			client_id: GROK_CLIENT_ID,
			code,
			redirect_uri: redirectUri,
			code_verifier: verifier,
			code_challenge: challenge,
			code_challenge_method: "S256",
		}).toString(),
	});
	if (response.status === 403) {
		throw new OAuthEndpointError(
			"grok token endpoint refused the exchange (HTTP 403): your X plan does not include " +
				"the API OAuth entitlement; an X Premium or xAI subscription with API access is required",
			403,
		);
	}
	if (!response.ok) {
		throw await oauthEndpointError(response, "grok");
	}
	return grokSession(
		parseTokenResponse(await response.json()),
		discovery.tokenEndpoint,
	);
}

/**
 * Grok のセッションを更新する（グラントはフォームエンコード形式）
 *
 * @param session - 保存済みのセッション
 * @returns 保存する更新後のセッション
 */
export async function refreshGrok(session: GrokSession): Promise<GrokSession> {
	const response = await proxiedFetch(session.tokenEndpoint, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "refresh_token",
			client_id: GROK_CLIENT_ID,
			refresh_token: session.refreshToken,
		}).toString(),
	});
	if (!response.ok) {
		throw await oauthEndpointError(response, "grok");
	}
	const next = grokSession(
		parseTokenResponse(await response.json()),
		session.tokenEndpoint,
		session.refreshToken,
	);
	return {
		...next,
		...(session.account === undefined ? {} : { account: session.account }),
		...(next.scopes === undefined && session.scopes !== undefined
			? { scopes: session.scopes }
			: {}),
	};
}

/**
 * Grok のセッション更新に失敗し、再ログインが必要かを判定する
 *
 * @param error - 更新時に送出されたエラー
 * @returns 再ログイン以外に復旧手段がなければ true
 */
export function isGrokPermanentRefreshError(error: unknown): boolean {
	return (
		error instanceof OAuthEndpointError && error.oauthCode === "invalid_grant"
	);
}

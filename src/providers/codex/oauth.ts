import { decodeJwtPayload } from "../../auth/jwt.js";
import type { FlowSpec } from "../../auth/oauth-flow.js";
import type { CodexSession } from "../../auth/session-types.js";
import { proxiedFetch } from "../../core/http.js";
import { isRecord } from "../../core/is-record.js";
import {
	OAuthEndpointError,
	oauthEndpointError,
} from "../../core/oauth-error.js";
import {
	CODEX_AUTHORIZE_URL,
	CODEX_CLIENT_ID,
	CODEX_TOKEN_URL,
} from "./constants.js";

const CODEX_SCOPE =
	"openid profile email offline_access api.connectors.read api.connectors.invoke";
const CODEX_CALLBACK_PATH = "/auth/callback";

/** ログイン状態を復旧できないことを示す、更新グラントの拒否理由 */
const PERMANENT_REFRESH_CODES = new Set([
	"refresh_token_expired",
	"refresh_token_reused",
	"refresh_token_invalidated",
	"invalid_grant",
]);

/**
 * OAuth フローエンジンに渡す Codex 固有の固定設定
 */
export const codexFlow: FlowSpec = {
	callbackPath: CODEX_CALLBACK_PATH,
	listen: { host: "localhost", ports: [1455, 1457] },
	buildAuthorizeUrl({ redirectUri, state, pkce }) {
		const params = new URLSearchParams({
			response_type: "code",
			client_id: CODEX_CLIENT_ID,
			redirect_uri: redirectUri,
			scope: CODEX_SCOPE,
			code_challenge: pkce.challenge,
			code_challenge_method: "S256",
			state,
			id_token_add_organizations: "true",
			codex_cli_simplified_flow: "true",
			originator: "codex_cli_rs",
		});
		return `${CODEX_AUTHORIZE_URL}?${params.toString()}`;
	},
};

/** トークンエンドポイントの応答形式（使用する部分のみ） */
interface CodexTokenResponse {
	access_token?: string;
	refresh_token?: string;
	expires_in?: number;
	id_token?: string;
}

/** 想定した型で返されたトークンのフィールドだけを残す */
function parseTokenResponse(value: unknown): CodexTokenResponse {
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
	};
}

/** ID トークンのペイロードから `chatgpt_account_id` を取り出す */
function accountIdOf(idToken: string | undefined): string {
	const payload = idToken === undefined ? undefined : decodeJwtPayload(idToken);
	const auth = payload?.["https://api.openai.com/auth"];
	const accountId = isRecord(auth) ? auth.chatgpt_account_id : undefined;
	if (typeof accountId !== "string" || accountId.length === 0) {
		throw new Error(
			"codex login did not return a chatgpt account id; cannot use the subscription",
		);
	}
	return accountId;
}

/**
 * Codex の ID トークンからデコードしたユーザー識別情報のクレーム
 */
export interface CodexProfileClaims {
	emailAddress?: string;
	planType?: string;
}

/**
 * Codex の ID トークンからユーザー識別情報のクレームをデコードする
 *
 * 副作用のない軽量な処理で、
 * {@link accountIdOf} と同様に検証は行わない
 *
 * クレームのパスは codex-rs の `login/src/token_data.rs` に従う
 * メールアドレスは最上位の `email` を優先し、なければ `https://api.openai.com/profile`.email を使う
 * プランは `https://api.openai.com/auth`.chatgpt_plan_type にある
 *
 * @param idToken - 保存済みまたは発行直後の ID トークン（あれば）
 * @returns トークンに含まれていたクレーム
 *   デコードできなければ空
 */
export function codexProfileClaims(
	idToken: string | undefined,
): CodexProfileClaims {
	const payload = idToken === undefined ? undefined : decodeJwtPayload(idToken);
	if (payload === undefined) {
		return {};
	}
	const profile = payload["https://api.openai.com/profile"];
	const profileEmail = isRecord(profile) ? profile.email : undefined;
	const email = payload.email ?? profileEmail;
	const auth = payload["https://api.openai.com/auth"];
	const plan = isRecord(auth) ? auth.chatgpt_plan_type : undefined;
	return {
		...(typeof email === "string" && email.length > 0
			? { emailAddress: email }
			: {}),
		...(typeof plan === "string" && plan.length > 0 ? { planType: plan } : {}),
	};
}

/**
 * トークン応答の有効期限をエポックミリ秒で返す
 *
 * expires_in を優先し、なければ JWT の exp を使う
 *
 * @param tokens - トークンエンドポイントの応答
 * @param accessToken - 代替の有効期限に使う JWT の exp を含むアクセストークン
 * @returns 有効期限
 *   どちらからも取得できなければ undefined
 */
function codexExpiresAt(
	tokens: CodexTokenResponse,
	accessToken: string,
): number | undefined {
	if (typeof tokens.expires_in === "number" && tokens.expires_in > 0) {
		return Date.now() + tokens.expires_in * 1000;
	}
	const exp = decodeJwtPayload(accessToken)?.exp;
	return typeof exp === "number" && exp > 0 ? exp * 1000 : undefined;
}

/**
 * トークン応答からセッションを組み立てる
 *
 * 有効期限は expires_in を優先し、なければ JWT の exp を使う
 */
function codexSession(
	tokens: CodexTokenResponse,
	fallback?: CodexSession,
): CodexSession {
	if (
		typeof tokens.access_token !== "string" ||
		tokens.access_token.length === 0
	) {
		throw new Error("codex token endpoint returned no access token");
	}
	const refreshToken = tokens.refresh_token ?? fallback?.refreshToken;
	if (refreshToken === undefined) {
		throw new Error("codex token endpoint returned no refresh token");
	}
	const expiresAt = codexExpiresAt(tokens, tokens.access_token);
	if (expiresAt === undefined) {
		throw new Error("codex token endpoint returned no usable expiry");
	}
	// Identity claims come from the freshest id token; a refresh that omits
	// one keeps the claims the stored session already had.
	const idToken = tokens.id_token ?? fallback?.idToken;
	const claims = {
		...(fallback?.emailAddress === undefined
			? {}
			: { emailAddress: fallback.emailAddress }),
		...(fallback?.planType === undefined
			? {}
			: { planType: fallback.planType }),
		...codexProfileClaims(tokens.id_token),
	};
	return {
		accessToken: tokens.access_token,
		refreshToken,
		expiresAt,
		accountId:
			tokens.id_token === undefined && fallback !== undefined
				? fallback.accountId
				: accountIdOf(tokens.id_token),
		...(idToken === undefined ? {} : { idToken }),
		...claims,
	};
}

/**
 * 認可コードを Codex のセッションに交換する（グラントはフォームエンコード形式）
 *
 * @param code - コールバックで受け取った認可コード
 * @param verifier - この認可リクエスト用に生成した PKCE 検証子
 * @param redirectUri - この認可リクエストのリダイレクト URI
 * @returns 保存するセッション
 */
export async function exchangeCodexCode(
	code: string,
	verifier: string,
	redirectUri: string,
): Promise<CodexSession> {
	const response = await proxiedFetch(CODEX_TOKEN_URL, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "authorization_code",
			code,
			redirect_uri: redirectUri,
			client_id: CODEX_CLIENT_ID,
			code_verifier: verifier,
		}).toString(),
	});
	if (!response.ok) {
		throw await oauthEndpointError(response, "codex");
	}
	return codexSession(parseTokenResponse(await response.json()));
}

/**
 * Codex のセッションを更新する（認可コードの交換とは異なり、グラントは JSON 形式）
 *
 * @param session - 保存済みのセッション
 * @returns 保存する更新後のセッション
 */
export async function refreshCodex(
	session: CodexSession,
): Promise<CodexSession> {
	const response = await proxiedFetch(CODEX_TOKEN_URL, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			client_id: CODEX_CLIENT_ID,
			grant_type: "refresh_token",
			refresh_token: session.refreshToken,
		}),
	});
	if (!response.ok) {
		throw await oauthEndpointError(response, "codex");
	}
	return codexSession(parseTokenResponse(await response.json()), session);
}

/**
 * Codex のセッション更新に失敗し、再ログインが必要かを判定する
 *
 * @param error - 更新時に送出されたエラー
 * @returns 再ログイン以外に復旧手段がなければ true
 */
export function isCodexPermanentRefreshError(error: unknown): boolean {
	return (
		error instanceof OAuthEndpointError &&
		error.oauthCode !== undefined &&
		PERMANENT_REFRESH_CODES.has(error.oauthCode)
	);
}

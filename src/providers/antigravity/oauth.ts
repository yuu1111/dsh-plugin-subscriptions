import type { FlowSpec } from "../../auth/oauth-flow.js";
import type { AntigravitySession } from "../../auth/session-types.js";
import type { FetchFn } from "../../core/async.js";
import { proxiedFetch } from "../../core/http.js";
import { isRecord } from "../../core/is-record.js";
import {
	OAuthEndpointError,
	oauthEndpointError,
} from "../../core/oauth-error.js";
import {
	ANTIGRAVITY_AUTHORIZE_URL,
	ANTIGRAVITY_SCOPES,
	ANTIGRAVITY_TOKEN_URL,
	ANTIGRAVITY_USERINFO_URL,
	type AntigravityOAuthConfig,
	type AntigravityRuntimeConfig,
} from "./config.js";
import { callInternal } from "./http.js";

const ANTIGRAVITY_CALLBACK_PATH = "/oauth-callback";

/**
 * Google authorization-code + PKCE flow for Antigravity.
 *
 * @param oauth - OAuth クライアント設定
 * @returns ログインフローの定義
 */
export function antigravityFlow(oauth: AntigravityOAuthConfig): FlowSpec {
	return {
		callbackPath: ANTIGRAVITY_CALLBACK_PATH,
		listen: { host: "localhost", ports: [51121, 0] },
		timeoutMs: 5 * 60_000,
		buildAuthorizeUrl({ redirectUri, state, pkce }) {
			const params = new URLSearchParams({
				access_type: "offline",
				client_id: oauth.clientId,
				code_challenge: pkce.challenge,
				code_challenge_method: "S256",
				include_granted_scopes: "true",
				prompt: "consent",
				redirect_uri: redirectUri,
				response_type: "code",
				scope: ANTIGRAVITY_SCOPES.join(" "),
				state,
			});
			return `${ANTIGRAVITY_AUTHORIZE_URL}?${params.toString()}`;
		},
	};
}

interface GoogleTokenResponse {
	access_token?: string;
	refresh_token?: string;
	expires_in?: number;
	scope?: string;
}

/** Fields of the wrong type are dropped, so each caller's existing "missing field" error still fires. */
function parseTokenResponse(value: unknown): GoogleTokenResponse {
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

interface AntigravityAccountInfo {
	projectId: string;
	account?: string;
	plan?: string;
}

function projectIdOf(value: unknown): string | undefined {
	if (typeof value === "string" && value.length > 0) {
		return value;
	}
	if (isRecord(value)) {
		const id = value.id;
		if (typeof id === "string" && id.length > 0) {
			return id;
		}
	}
	return undefined;
}

interface Tier {
	id?: string;
	name?: string;
}

interface LoadCodeAssistResponse {
	cloudaicompanionProject?: unknown;
	currentTier?: Tier;
	paidTier?: Tier & { availableCredits?: { creditAmount?: number | string }[] };
	allowedTiers?: (Tier & { isDefault?: boolean })[];
}

function parseTier(value: unknown): Tier | undefined {
	if (!isRecord(value)) {
		return undefined;
	}
	return {
		...(typeof value.id === "string" ? { id: value.id } : {}),
		...(typeof value.name === "string" ? { name: value.name } : {}),
	};
}

/**
 * loadCodeAssist の応答から利用できるフィールドだけを取り出す
 *
 * @param value - 上流の応答本文
 * @returns 検証済みの loadCodeAssist 応答
 */
export function parseLoadCodeAssist(value: unknown): LoadCodeAssistResponse {
	if (!isRecord(value)) {
		return {};
	}
	const currentTier = parseTier(value.currentTier);
	const paid = parseTier(value.paidTier);
	const credits =
		isRecord(value.paidTier) && Array.isArray(value.paidTier.availableCredits)
			? value.paidTier.availableCredits.flatMap((credit: unknown) =>
					isRecord(credit) &&
					(typeof credit.creditAmount === "number" ||
						typeof credit.creditAmount === "string")
						? [{ creditAmount: credit.creditAmount }]
						: [],
				)
			: undefined;
	return {
		cloudaicompanionProject: value.cloudaicompanionProject,
		...(currentTier === undefined ? {} : { currentTier }),
		...(paid === undefined
			? {}
			: {
					paidTier: {
						...paid,
						...(credits === undefined ? {} : { availableCredits: credits }),
					},
				}),
		...(Array.isArray(value.allowedTiers)
			? {
					allowedTiers: value.allowedTiers.flatMap((tier: unknown) => {
						const parsed = parseTier(tier);
						return parsed === undefined || !isRecord(tier)
							? []
							: [
									{
										...parsed,
										...(typeof tier.isDefault === "boolean"
											? { isDefault: tier.isDefault }
											: {}),
									},
								];
					}),
				}
			: {}),
	};
}

/**
 * Poll onboardUser until the project is provisioned or the attempts run out.
 *
 * @param onboardBody - onboardUser のリクエスト本文
 * @param accessToken - アクセストークン
 * @param runtime - 実行時設定
 * @param fetchFn - 通信に使う fetch 関数
 * @returns 発行されたプロジェクト ID、完了しなければ undefined
 */
async function onboardAntigravityProject(
	onboardBody: { tierId: string; metadata: Record<string, string> },
	accessToken: string,
	runtime: AntigravityRuntimeConfig,
	fetchFn: FetchFn,
): Promise<string | undefined> {
	for (let attempt = 0; attempt < 10; attempt++) {
		const result = await callInternal(
			"onboardUser",
			onboardBody,
			accessToken,
			runtime,
			fetchFn,
		);
		if (isRecord(result) && result.done === true) {
			return projectIdOf(
				isRecord(result.response)
					? result.response.cloudaicompanionProject
					: undefined,
			);
		}
		await new Promise((resolve) => setTimeout(resolve, 1_000));
	}
	return undefined;
}

/**
 * Read the account email for display; any failure leaves it undefined.
 *
 * @param accessToken - アクセストークン
 * @param fetchFn - 通信に使う fetch 関数
 * @returns メールアドレス、取得できなければ undefined
 */
async function fetchAntigravityEmail(
	accessToken: string,
	fetchFn: FetchFn,
): Promise<string | undefined> {
	try {
		const profileResponse = await fetchFn(ANTIGRAVITY_USERINFO_URL, {
			headers: {
				authorization: `Bearer ${accessToken}`,
				accept: "application/json",
			},
		});
		if (!profileResponse.ok) {
			return undefined;
		}
		const profile: unknown = await profileResponse.json();
		if (
			isRecord(profile) &&
			typeof profile.email === "string" &&
			profile.email.length > 0
		) {
			return profile.email;
		}
	} catch {
		// Identity is display-only; project discovery is the login boundary.
	}
	return undefined;
}

/**
 * Read (and, when enabled, initialize) the Antigravity project/account.
 *
 * @param accessToken - アクセストークン
 * @param runtime - 実行時設定
 * @param fetchFn - 通信に使う fetch 関数
 * @returns プロジェクトとアカウントの情報
 */
export async function discoverAntigravityAccount(
	accessToken: string,
	runtime: AntigravityRuntimeConfig = {},
	fetchFn: FetchFn = proxiedFetch,
): Promise<AntigravityAccountInfo> {
	const metadata = {
		ideType: "ANTIGRAVITY",
		platform: "PLATFORM_UNSPECIFIED",
		pluginType: "GEMINI",
	};
	const load = parseLoadCodeAssist(
		await callInternal(
			"loadCodeAssist",
			{ metadata },
			accessToken,
			runtime,
			fetchFn,
		),
	);
	let projectId = projectIdOf(load.cloudaicompanionProject);
	if (projectId === undefined && runtime.onboard !== false) {
		const tierId =
			load.allowedTiers?.find((tier) => tier.isDefault)?.id ?? "LEGACY";
		projectId = await onboardAntigravityProject(
			{ tierId, metadata },
			accessToken,
			runtime,
			fetchFn,
		);
	}
	if (projectId === undefined) {
		throw new Error(
			"Antigravity account has no Cloud AI Companion project; open Antigravity and complete onboarding, then log in again",
		);
	}

	const account = await fetchAntigravityEmail(accessToken, fetchFn);
	const plan =
		load.paidTier?.name ??
		load.paidTier?.id ??
		load.currentTier?.name ??
		load.currentTier?.id;
	return {
		projectId,
		...(account === undefined ? {} : { account }),
		...(typeof plan !== "string" || plan.length === 0 ? {} : { plan }),
	};
}

function sessionFromTokens(
	tokens: GoogleTokenResponse,
	account: AntigravityAccountInfo,
	fallback?: AntigravitySession,
): AntigravitySession {
	if (
		typeof tokens.access_token !== "string" ||
		tokens.access_token.length === 0
	) {
		throw new Error("Antigravity token endpoint returned no access token");
	}
	const refreshToken = tokens.refresh_token ?? fallback?.refreshToken;
	if (refreshToken === undefined || refreshToken.length === 0) {
		throw new Error(
			"Antigravity token endpoint returned no refresh token; revoke the app grant and log in again",
		);
	}
	if (typeof tokens.expires_in !== "number" || tokens.expires_in <= 0) {
		throw new Error("Antigravity token endpoint returned no usable expiry");
	}
	return {
		accessToken: tokens.access_token,
		refreshToken,
		expiresAt: Date.now() + tokens.expires_in * 1000,
		projectId: account.projectId,
		...(tokens.scope === undefined ? {} : { scopes: tokens.scope }),
		...(account.account === undefined ? {} : { account: account.account }),
		...(account.plan === undefined ? {} : { plan: account.plan }),
	};
}

/**
 * Exchange a Google OAuth authorization code and discover the Antigravity project.
 *
 * @param code - 認可コード
 * @param verifier - PKCE の code verifier
 * @param redirectUri - リダイレクト URI
 * @param oauth - OAuth クライアント設定
 * @param runtime - 実行時設定
 * @param fetchFn - 通信に使う fetch 関数
 * @returns 取得したセッション
 */
export async function exchangeAntigravityCode(
	code: string,
	verifier: string,
	redirectUri: string,
	oauth: AntigravityOAuthConfig,
	runtime: AntigravityRuntimeConfig = {},
	fetchFn: FetchFn = proxiedFetch,
): Promise<AntigravitySession> {
	const body = new URLSearchParams({
		grant_type: "authorization_code",
		code,
		redirect_uri: redirectUri,
		client_id: oauth.clientId,
		code_verifier: verifier,
		...(oauth.clientSecret === undefined
			? {}
			: { client_secret: oauth.clientSecret }),
	});
	const response = await fetchFn(ANTIGRAVITY_TOKEN_URL, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: body.toString(),
	});
	if (!response.ok) {
		throw await oauthEndpointError(response, "Antigravity");
	}
	const tokens = parseTokenResponse(await response.json());
	if (typeof tokens.access_token !== "string") {
		throw new Error("Antigravity token endpoint returned no access token");
	}
	const account = await discoverAntigravityAccount(
		tokens.access_token,
		runtime,
		fetchFn,
	);
	return sessionFromTokens(tokens, account);
}

/**
 * Refresh a stored Antigravity Google token, preserving project/account metadata.
 *
 * @param session - 保存済みのセッション
 * @param oauth - OAuth クライアント設定
 * @param fetchFn - 通信に使う fetch 関数
 * @returns 更新後のセッション
 */
export async function refreshAntigravity(
	session: AntigravitySession,
	oauth: AntigravityOAuthConfig,
	fetchFn: FetchFn = proxiedFetch,
): Promise<AntigravitySession> {
	const body = new URLSearchParams({
		grant_type: "refresh_token",
		refresh_token: session.refreshToken,
		client_id: oauth.clientId,
		...(oauth.clientSecret === undefined
			? {}
			: { client_secret: oauth.clientSecret }),
	});
	const response = await fetchFn(ANTIGRAVITY_TOKEN_URL, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: body.toString(),
	});
	if (!response.ok) {
		throw await oauthEndpointError(response, "Antigravity");
	}
	return sessionFromTokens(
		parseTokenResponse(await response.json()),
		{
			projectId: session.projectId,
			...(session.account === undefined ? {} : { account: session.account }),
			...(session.plan === undefined ? {} : { plan: session.plan }),
		},
		session,
	);
}

/**
 * Refresh failures that require a fresh Google consent grant.
 *
 * @param error - 更新時の失敗
 * @returns 再同意が必要な失敗なら true
 */
export function isAntigravityPermanentRefreshError(error: unknown): boolean {
	return (
		error instanceof OAuthEndpointError &&
		(error.status === 400 || error.status === 401 || error.status === 403) &&
		(error.oauthCode === "invalid_grant" || error.status !== 400)
	);
}

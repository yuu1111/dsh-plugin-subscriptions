import type { AttachmentStore } from "@deepseek-ai/dsh-attachment";
import type {
	GenerateOptions,
	LlmModelInfo,
	LlmProviderInfo,
	LlmResolvedModelInfo,
	StreamChunk,
} from "@deepseek-ai/dsh-llm";
import {
	EMPTY_RESPONSE_CODE,
	errorChain,
	LlmAdapter,
	LlmError,
	ReasoningEffortId,
} from "@deepseek-ai/dsh-llm";
import type { FlowSpec } from "../../auth/oauth-flow.js";
import type { AntigravitySession } from "../../auth/store.js";
import {
	ANTIGRAVITY_QUOTA_SCOPES,
	antigravityQuotaApplies,
} from "../../core/antigravity-model-id.js";
import type { FetchFn } from "../../core/async.js";
import { DISCOVERY_TIMEOUT_MS, idleWatchdog } from "../../core/async.js";
import { defined } from "../../core/defined.js";
import {
	ACCOUNT_SUSPENDED_CODE,
	httpLlmError,
	mapFetchFailure,
} from "../../core/errors.js";
import { proxiedFetch } from "../../core/http.js";
import { isRecord } from "../../core/is-record.js";
import {
	OAuthEndpointError,
	oauthEndpointError,
} from "../../core/oauth-error.js";
import type { ProviderId } from "../../core/provider-id.js";
import type { RateLimitWait } from "../../core/rate-limit.js";
import {
	DEFAULT_RATE_LIMIT_WAIT,
	DEFAULT_RETRY,
	subscriptionRetryPolicy,
} from "../../core/rate-limit.js";
import type { ProviderUsage, UsageWindow } from "../../core/usage-types.js";
import { antigravityReasoning } from "../../translate/antigravity/thinking.js";
import type { AntigravityRequest } from "../../translate/antigravity/translate.js";
import {
	parseAntigravityEvent,
	parseAntigravityResponse,
	streamAntigravity,
	toAntigravityRequest,
} from "../../translate/antigravity/translate.js";
import { resolveImages } from "../../translate/resolved.js";
import {
	type AccountTokenManager,
	unionAccountCatalogs,
} from "../base/accounts.js";
import type { CatalogPersistence } from "../base/catalog-cache.js";
import {
	discoverOrRetryAuth,
	isDiscoveryAborted,
	isMissingOrInvalidCredential,
	ModelCatalogCache,
} from "../base/catalog-cache.js";
import type { DiscoveredModel, ModelEntry } from "../base/models.js";
import { discoverAcrossAccounts, mergeReasoning } from "../base/models.js";
import type { PoolAdapter } from "../pool/adapter.js";
import {
	groupAntigravityModels,
	isAntigravityChatModel,
	selectAntigravityVariant,
} from "./models.js";
import {
	ANTIGRAVITY_DEFAULT_CLIENT_ID,
	ANTIGRAVITY_DEFAULT_CLIENT_SECRET,
} from "./oauth-client.js";
import { parseAntigravityQuotaSummary } from "./usage.js";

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
const ANTIGRAVITY_CALLBACK_PATH = "/oauth-callback";
const ANTIGRAVITY_CONTEXT_WINDOW = 1_024_000;
// Fallback only when discovery is unavailable or the model omits its output cap.
const ANTIGRAVITY_DEFAULT_MAX_TOKENS = 32_768;

/**
 * Antigravity, not Gemini CLI, OAuth scopes from the local reference clients.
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
 * OAuth client configuration; explicit clients override the bundled desktop identity.
 */
export interface AntigravityOAuthConfig {
	clientId: string;
	clientSecret?: string;
}

/**
 * Runtime endpoint configuration.
 */
export interface AntigravityRuntimeConfig {
	// Pin one origin; omitted uses daily with production fallback on endpoint failures.
	baseURL?: string;
	userAgent?: string;
	// Activate an eligible account when loadCodeAssist has no project yet.
	onboard?: boolean;
}

/**
 * Resolve a client pair: plugin config, environment, then the public desktop default.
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
 * Normalize the configured API origin and reject paths/credentials.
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

/** Try the production endpoint only when the default endpoint is unavailable. */
async function fetchAntigravity(
	method: string,
	init: RequestInit,
	runtime: AntigravityRuntimeConfig,
	fetchFn: FetchFn,
): Promise<Response> {
	// Explicit origins stay pinned, and onboarding is not repeated across endpoints.
	const endpoints =
		runtime.baseURL?.trim() || method === "onboardUser"
			? [antigravityBaseURL(runtime.baseURL)]
			: [ANTIGRAVITY_DEFAULT_BASE_URL, ANTIGRAVITY_PROD_BASE_URL];
	for (const [index, endpoint] of endpoints.entries()) {
		init.signal?.throwIfAborted();
		let response: Response;
		try {
			response = await fetchFn(`${endpoint}/v1internal:${method}`, init);
		} catch (error) {
			if (init.signal?.aborted || index === endpoints.length - 1) {
				throw error;
			}
			continue;
		}
		if (
			index === endpoints.length - 1 ||
			![404, 502, 503, 504].includes(response.status)
		) {
			return response;
		}
		await response.body?.cancel();
	}
	throw new Error("Antigravity endpoint list is empty");
}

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

/**
 * Shared Antigravity API headers.
 *
 * @param accessToken - アクセストークン
 * @param userAgent - User-Agent ヘッダーの値
 * @returns リクエストヘッダー
 */
export function antigravityHeaders(
	accessToken: string,
	userAgent = ANTIGRAVITY_DEFAULT_USER_AGENT,
): Record<string, string> {
	return {
		authorization: `Bearer ${accessToken}`,
		"content-type": "application/json",
		"user-agent": userAgent,
	};
}

/** POST a v1internal JSON method and classify non-2xx responses. */
async function callInternal(
	method: string,
	body: unknown,
	accessToken: string,
	runtime: AntigravityRuntimeConfig,
	fetchFn: FetchFn,
	signal?: AbortSignal,
): Promise<unknown> {
	const response = await fetchAntigravity(
		method,
		{
			method: "POST",
			headers: antigravityHeaders(accessToken, runtime.userAgent),
			body: JSON.stringify(body),
			...(signal === undefined ? {} : { signal }),
		},
		runtime,
		fetchFn,
	);
	if (!response.ok) {
		throw await httpLlmError(response, `Antigravity ${method}`);
	}
	return response.json();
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

function parseLoadCodeAssist(value: unknown): LoadCodeAssistResponse {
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

interface AntigravityWireModel {
	model?: string;
	displayName?: string;
	isInternal?: boolean;
	disabled?: boolean;
	selectable?: boolean;
	thinkingLevel?: number;
	thinkingBudget?: number;
	description?: string;
	inputTokenLimit?: number;
	maxInputTokens?: number;
	maxOutputTokens?: number;
	quotaInfo?: { remainingFraction?: number; resetTime?: string };
	weeklyQuotaInfo?: { remainingFraction?: number; resetTime?: string };
	weeklyQuota?: { remainingFraction?: number; resetTime?: string };
}

interface AntigravityModelsResponse {
	models?: Record<string, AntigravityWireModel>;
	agentModelSorts?: { groups?: { modelIds?: string[] }[] }[];
	tabModelIds?: string[];
	imageGenerationModelIds?: string[];
}

function stringsOf(value: unknown): string[] | undefined {
	return Array.isArray(value)
		? value.filter((entry): entry is string => typeof entry === "string")
		: undefined;
}

function parseQuota(
	value: unknown,
): { remainingFraction?: number; resetTime?: string } | undefined {
	if (!isRecord(value)) {
		return undefined;
	}
	return {
		...(typeof value.remainingFraction === "number"
			? { remainingFraction: value.remainingFraction }
			: {}),
		...(typeof value.resetTime === "string"
			? { resetTime: value.resetTime }
			: {}),
	};
}

function parseWireModel(value: unknown): AntigravityWireModel {
	if (!isRecord(value)) {
		return {};
	}
	const quotaInfo = parseQuota(value.quotaInfo);
	const weeklyQuotaInfo = parseQuota(value.weeklyQuotaInfo);
	const weeklyQuota = parseQuota(value.weeklyQuota);
	return {
		...(typeof value.model === "string" ? { model: value.model } : {}),
		...(typeof value.displayName === "string"
			? { displayName: value.displayName }
			: {}),
		...(typeof value.isInternal === "boolean"
			? { isInternal: value.isInternal }
			: {}),
		...(typeof value.disabled === "boolean"
			? { disabled: value.disabled }
			: {}),
		...(typeof value.selectable === "boolean"
			? { selectable: value.selectable }
			: {}),
		...(typeof value.thinkingLevel === "number"
			? { thinkingLevel: value.thinkingLevel }
			: {}),
		...(typeof value.thinkingBudget === "number"
			? { thinkingBudget: value.thinkingBudget }
			: {}),
		...(typeof value.description === "string"
			? { description: value.description }
			: {}),
		...(typeof value.inputTokenLimit === "number"
			? { inputTokenLimit: value.inputTokenLimit }
			: {}),
		...(typeof value.maxInputTokens === "number"
			? { maxInputTokens: value.maxInputTokens }
			: {}),
		...(typeof value.maxOutputTokens === "number"
			? { maxOutputTokens: value.maxOutputTokens }
			: {}),
		...(quotaInfo === undefined ? {} : { quotaInfo }),
		...(weeklyQuotaInfo === undefined ? {} : { weeklyQuotaInfo }),
		...(weeklyQuota === undefined ? {} : { weeklyQuota }),
	};
}

/** A payload with no usable `models` object keeps that member absent, which the catalog fetch reports as an error. */
function parseModelsResponse(value: unknown): AntigravityModelsResponse {
	if (!isRecord(value)) {
		return {};
	}
	const tabModelIds = stringsOf(value.tabModelIds);
	const imageGenerationModelIds = stringsOf(value.imageGenerationModelIds);
	return {
		...(isRecord(value.models)
			? {
					models: Object.fromEntries(
						Object.entries(value.models).map(([id, model]) => [
							id,
							parseWireModel(model),
						]),
					),
				}
			: {}),
		...(Array.isArray(value.agentModelSorts)
			? {
					agentModelSorts: value.agentModelSorts.map((sort: unknown) =>
						isRecord(sort) && Array.isArray(sort.groups)
							? {
									groups: sort.groups.map((group: unknown) => {
										const modelIds = isRecord(group)
											? stringsOf(group.modelIds)
											: undefined;
										return modelIds === undefined ? {} : { modelIds };
									}),
								}
							: {},
					),
				}
			: {}),
		...(tabModelIds === undefined ? {} : { tabModelIds }),
		...(imageGenerationModelIds === undefined
			? {}
			: { imageGenerationModelIds }),
	};
}

/** Correct a stale Gemini version label only when the wire enum and the actual catalog ID agree. */
function catalogName(id: string, model: AntigravityWireModel): string {
	const fallback = id
		.split("-")
		.map((word) =>
			word.length === 0 ? word : word.charAt(0).toUpperCase() + word.slice(1),
		)
		.join(" ");
	const label = model.displayName?.trim() || undefined;
	const concrete =
		typeof model.model === "string" &&
		/^MODEL_GOOGLE_GEMINI_(\d+(?:_\d+)*)_([A-Z]+(?:_[A-Z]+)*)$/.exec(
			model.model,
		);
	if (!concrete) {
		return label ?? fallback;
	}
	const [, rawVersion, rawSuffix] = concrete;
	if (rawVersion === undefined || rawSuffix === undefined) {
		return label ?? fallback;
	}
	const version = rawVersion.replace(/_/g, ".");
	const suffix = rawSuffix.toLowerCase().split("_");
	if (id !== ["gemini", version, ...suffix].join("-")) {
		return label ?? fallback;
	}
	const inLabel = label && /\bGemini\s+(\d+(?:\.\d+)*)\b/i.exec(label);
	if (label && (!inLabel || inLabel[1] === version)) {
		return label;
	}
	return [
		"Gemini",
		version,
		...suffix.map((word) => word.charAt(0).toUpperCase() + word.slice(1)),
	].join(" ");
}

/**
 * Fetch the authenticated account's live Antigravity model catalog.
 *
 * @param session - セッション
 * @param runtime - 実行時設定
 * @param fetchFn - 通信に使う fetch 関数
 * @param signal - 中断用シグナル
 * @returns 検出したモデルの一覧
 */
export async function fetchAntigravityModels(
	session: AntigravitySession,
	runtime: AntigravityRuntimeConfig = {},
	fetchFn: FetchFn = proxiedFetch,
	signal?: AbortSignal,
): Promise<DiscoveredModel[]> {
	const payload = parseModelsResponse(
		await callInternal(
			"fetchAvailableModels",
			{ project: session.projectId },
			session.accessToken,
			runtime,
			fetchFn,
			signal,
		),
	);
	if (typeof payload.models !== "object" || payload.models === null) {
		throw new Error("Antigravity models endpoint returned no models object");
	}
	const nonChat = new Set([
		...(payload.tabModelIds ?? []),
		...(payload.imageGenerationModelIds ?? []),
	]);
	const ordered = (payload.agentModelSorts ?? []).flatMap((sort) =>
		(sort.groups ?? []).flatMap((group) => group.modelIds ?? []),
	);
	// tieredModelIds also contains category-only routes (e.g. pro, flashLite).
	// Only agentModelSorts describes the native selector's inventory.
	const selectable = ordered.length ? new Set(ordered) : undefined;
	const models = Object.entries(payload.models).map(
		([id, model]): DiscoveredModel => ({
			id,
			antigravity: {
				visible:
					model.isInternal !== true &&
					model.disabled !== true &&
					model.selectable !== false &&
					!nonChat.has(id) &&
					(selectable === undefined
						? isAntigravityChatModel(id)
						: selectable.has(id)),
				...thinkingFields(model),
			},
			...(ordered.length ? { priority: priorityOf(ordered, id) } : {}),
			name: catalogName(id, model),
			...(model.description === undefined
				? {}
				: { description: model.description }),
			contextWindow:
				model.inputTokenLimit ??
				model.maxInputTokens ??
				ANTIGRAVITY_CONTEXT_WINDOW,
			...maxOutputFields(model),
			inputModalities: ["text", "image"],
		}),
	);
	if (models.length === 0) {
		throw new Error("Antigravity models endpoint returned an empty catalog");
	}
	return models.sort(
		(a, b) =>
			(a.priority ?? Number.MAX_SAFE_INTEGER) -
			(b.priority ?? Number.MAX_SAFE_INTEGER),
	);
}

/**
 * Sort priority of a model: its position in the native selector, or after all of them.
 *
 * @param ordered - セレクタ順のモデル ID
 * @param id - 対象のモデル ID
 * @returns 優先度
 */
function priorityOf(ordered: readonly string[], id: string): number {
	const position = ordered.indexOf(id);
	return position < 0 ? ordered.length : position;
}

/**
 * Thinking level and budget advertised by the model, when they are valid.
 *
 * @param model - 取得したモデル情報
 * @returns thinkingLevel と thinkingBudget のうち有効なもの
 */
function thinkingFields(model: AntigravityWireModel): {
	thinkingLevel?: "LOW" | "MEDIUM" | "HIGH";
	thinkingBudget?: number;
} {
	const levels = ["LOW", "MEDIUM", "HIGH"] as const;
	const { thinkingLevel, thinkingBudget } = model;
	return {
		...(Number.isInteger(thinkingLevel) &&
		defined(thinkingLevel, "model.thinkingLevel is missing") >= 1 &&
		defined(thinkingLevel, "model.thinkingLevel is missing") <= 3
			? {
					thinkingLevel:
						levels[
							defined(thinkingLevel, "model.thinkingLevel is missing") - 1
						],
				}
			: {}),
		...(Number.isSafeInteger(thinkingBudget) &&
		defined(thinkingBudget, "model.thinkingBudget is missing") >= -1
			? {
					thinkingBudget: defined(
						thinkingBudget,
						"model.thinkingBudget is missing",
					),
				}
			: {}),
	};
}

/**
 * The output token limit when it is a positive safe integer.
 *
 * @param model - 取得したモデル情報
 * @returns maxOutputTokens を含むオブジェクト、無効なら空
 */
function maxOutputFields(model: AntigravityWireModel): {
	maxOutputTokens?: number;
} {
	const limit = model.maxOutputTokens;
	return typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0
		? { maxOutputTokens: limit }
		: {};
}

function resetTime(value: unknown): number | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

function usageWindow(
	kind: UsageWindow["kind"],
	scope: string,
	quota: { remainingFraction?: number; resetTime?: string } | undefined,
): UsageWindow | undefined {
	const remaining = quota?.remainingFraction;
	if (typeof remaining !== "number" || !Number.isFinite(remaining)) {
		return undefined;
	}
	const resetsAt = resetTime(quota?.resetTime);
	return {
		kind,
		scope,
		usedPercent: Math.max(0, Math.min(100, (1 - remaining) * 100)),
		...(resetsAt === undefined ? {} : { resetsAt }),
	};
}

interface UsageReadContext {
	session: AntigravitySession;
	runtime: AntigravityRuntimeConfig;
	fetchFn: FetchFn;
	signal: AbortSignal | undefined;
}

/**
 * Read the shared quota summary; failures that would repeat on every call are rethrown.
 *
 * @param ctx - セッションと通信設定
 * @returns 共有クォータのウィンドウと、必要なスコープがすべて揃ったか
 */
async function readSharedWindows(
	ctx: UsageReadContext,
): Promise<{ shared: UsageWindow[]; complete: boolean }> {
	const { session, runtime, fetchFn, signal } = ctx;
	try {
		const summary = await callInternal(
			"retrieveUserQuotaSummary",
			{ project: session.projectId },
			session.accessToken,
			runtime,
			fetchFn,
			signal,
		);
		const shared = parseAntigravityQuotaSummary(summary);
		const complete = ANTIGRAVITY_QUOTA_SCOPES.slice(0, 2).every((scope) =>
			shared.some((window) => window.scope === scope),
		);
		return { shared, complete };
	} catch (error) {
		if (isDiscoveryAborted(error, signal)) {
			throw error;
		}
		// Auth, suspension and throttling failures must surface rather than
		// trigger extra requests: a disabled account answers every supplemental
		// call the same way, so falling through would only repeat the rejection.
		if (
			error instanceof LlmError &&
			[ACCOUNT_SUSPENDED_CODE, "AUTH", "RATE_LIMIT"].includes(error.code)
		) {
			throw error;
		}
		return { shared: [], complete: false };
	}
}

/**
 * Quota windows reported per model that the shared summary does not already cover.
 *
 * @param models - fetchAvailableModels の応答
 * @param shared - 共有クォータのウィンドウ
 * @returns 共有分に追加するウィンドウ
 */
function perModelWindows(
	models: AntigravityModelsResponse,
	shared: readonly UsageWindow[],
): UsageWindow[] {
	const roster = (models.agentModelSorts ?? []).flatMap((sort) =>
		(sort.groups ?? []).flatMap((group) => group.modelIds ?? []),
	);
	const selectable = roster.length ? new Set(roster) : undefined;
	const windows: UsageWindow[] = [];
	for (const [id, model] of Object.entries(models.models ?? {})) {
		if (
			model.isInternal ||
			model.disabled ||
			model.selectable === false ||
			!(selectable ? selectable.has(id) : isAntigravityChatModel(id))
		) {
			continue;
		}
		// Missing groups (notably Argon) retain their explicitly reported model quota.
		if (shared.some((window) => antigravityQuotaApplies(window.scope, id))) {
			continue;
		}
		windows.push(...modelQuotaWindows(id, model));
	}
	return windows;
}

/**
 * The ordinary and weekly quota windows one model reports.
 *
 * @param id - モデル ID
 * @param model - 取得したモデル情報
 * @returns 報告されたウィンドウ
 */
function modelQuotaWindows(
	id: string,
	model: AntigravityWireModel,
): UsageWindow[] {
	return [
		usageWindow("other", id, model.quotaInfo),
		usageWindow("weekly", id, model.weeklyQuotaInfo ?? model.weeklyQuota),
	].filter((window): window is UsageWindow => window !== undefined);
}

/**
 * Shared quota windows, supplemented by per-model windows when the summary is incomplete.
 *
 * @param ctx - セッションと通信設定
 * @returns 使用量ウィンドウの一覧
 */
async function readAntigravityWindows(
	ctx: UsageReadContext,
): Promise<UsageWindow[]> {
	const { session, runtime, fetchFn, signal } = ctx;
	const { shared, complete } = await readSharedWindows(ctx);
	if (complete) {
		return shared;
	}
	let models: AntigravityModelsResponse;
	try {
		models = parseModelsResponse(
			await callInternal(
				"fetchAvailableModels",
				{ project: session.projectId },
				session.accessToken,
				runtime,
				fetchFn,
				signal,
			),
		);
	} catch (error) {
		if (isDiscoveryAborted(error, signal) || shared.length === 0) {
			throw error;
		}
		// A missing supplemental lane must not discard valid shared quotas.
		return shared;
	}
	return [...shared, ...perModelWindows(models, shared)];
}

/**
 * Fetch plan and per-model quota windows when the upstream exposes them.
 *
 * @param session - セッション
 * @param runtime - 実行時設定
 * @param fetchFn - 通信に使う fetch 関数
 * @param signal - 中断用シグナル
 * @returns プランとクォータの使用量
 */
export async function fetchAntigravityUsage(
	session: AntigravitySession,
	runtime: AntigravityRuntimeConfig = {},
	fetchFn: FetchFn = proxiedFetch,
	signal?: AbortSignal,
): Promise<ProviderUsage> {
	const metadata = {
		ideType: "ANTIGRAVITY",
		platform: "PLATFORM_UNSPECIFIED",
		pluginType: "GEMINI",
	};
	const [windows, account] = await Promise.all([
		readAntigravityWindows({ session, runtime, fetchFn, signal }),
		callInternal(
			"loadCodeAssist",
			{ metadata },
			session.accessToken,
			runtime,
			fetchFn,
			signal,
		).then(parseLoadCodeAssist),
	]);
	const plan =
		account.paidTier?.name ??
		account.paidTier?.id ??
		account.currentTier?.name ??
		account.currentTier?.id ??
		session.plan;
	const credits = account.paidTier?.availableCredits?.[0]?.creditAmount;
	const displayPlan =
		credits === undefined
			? plan
			: `${plan ?? "Antigravity"} · ${String(credits)} credits`;
	return {
		supported: true,
		windows,
		...(displayPlan === undefined ? {} : { plan: displayPlan }),
	};
}

/**
 * URL for either v1internal generation transport.
 *
 * @param baseURL - ベース URL
 * @param stream - ストリーミングなら true
 * @returns 生成エンドポイントの URL
 */
export function antigravityGenerateURL(
	baseURL: string | undefined,
	stream: boolean,
): string {
	return `${antigravityBaseURL(baseURL)}/v1internal:${stream ? "streamGenerateContent?alt=sse" : "generateContent"}`;
}

/**
 * Forward one already-built payload to generateContent or streamGenerateContent.
 *
 * @param session - セッション
 * @param payload - 構築済みのペイロード
 * @param stream - ストリーミングなら true
 * @param runtime - 実行時設定
 * @param fetchFn - 通信に使う fetch 関数
 * @param signal - 中断用シグナル
 * @returns 上流のレスポンス
 */
export async function requestAntigravityContent(
	session: AntigravitySession,
	payload: AntigravityRequest,
	stream: boolean,
	runtime: AntigravityRuntimeConfig = {},
	fetchFn: FetchFn = proxiedFetch,
	signal?: AbortSignal,
): Promise<Response> {
	return fetchAntigravity(
		stream ? "streamGenerateContent?alt=sse" : "generateContent",
		{
			method: "POST",
			headers: {
				...antigravityHeaders(session.accessToken, runtime.userAgent),
				accept: stream ? "text/event-stream" : "application/json",
			},
			body: JSON.stringify(payload),
			...(signal === undefined ? {} : { signal }),
		},
		runtime,
		fetchFn,
	);
}

interface ModelSelection {
	options: GenerateOptions;
	wireModel: string;
	profile?: DiscoveredModel["antigravity"];
}

/**
 * Selection for a concrete (non-grouped) model id, validating any requested effort.
 *
 * @param options - 生成オプション
 * @param models - アカウントで利用できるモデル
 * @returns 送信に使うオプションとワイヤモデル
 */
function concreteModelSelection(
	options: GenerateOptions,
	models: readonly DiscoveredModel[],
): ModelSelection {
	// A synthetic group must not be sent to an account where only other models exist.
	if (!models.some((entry) => entry.id === options.model)) {
		throw new LlmError(
			`Antigravity model ${options.model} is not available for this account`,
			"NO_ADAPTER",
		);
	}
	const concrete = models.find((entry) => entry.id === options.model);
	const fixed = antigravityReasoning(options.model)?.efforts;
	const profile = concrete?.antigravity;
	const effort =
		profile?.thinkingLevel?.toLowerCase() ??
		(fixed?.length === 1 && /-(low|medium|high)$/.test(options.model)
			? fixed[0]?.id
			: undefined);
	const profileField = profile === undefined ? {} : { profile };
	if (concrete === undefined || effort === undefined) {
		return { options, wireModel: options.model, ...profileField };
	}
	if (
		options.reasoningEffort !== undefined &&
		options.reasoningEffort !== effort
	) {
		throw new LlmError(
			`Antigravity model ${options.model} does not support reasoning effort ${options.reasoningEffort}`,
			"UNSUPPORTED_REASONING_EFFORT",
		);
	}
	const { reasoningEffort: _effort, ...generation } = options;
	return { options: generation, wireModel: options.model, ...profileField };
}

/**
 * Antigravity アダプターの生成オプション
 */
export interface AntigravityAdapterOptions {
	models: readonly ModelEntry[];
	streamIdleTimeoutMs: number;
	tokens: AccountTokenManager<AntigravitySession>;
	pool?: () => PoolAdapter | undefined;
	rateLimit?: RateLimitWait;
	discovery: boolean;
	runtime?: AntigravityRuntimeConfig;
	onWarn?: (message: string) => void;
	fetchFn?: FetchFn;
	resolveAttachments?: () => AttachmentStore | undefined;
	catalogStore?: CatalogPersistence;
	onCatalogChanged?: () => void;
	accountCatalogStore?: (account: string) => CatalogPersistence;
	defaultEffortOf?: (model: string) => string | undefined;
}

/**
 * DSH provider adapter for the `antigravity` route.
 */
export class AntigravityAdapter extends LlmAdapter {
	private readonly catalog: ModelCatalogCache;
	private readonly accountCatalogs = new Map<string, ModelCatalogCache>();
	private accountCatalogsInvalidated = false;
	private readonly invalidatedAccounts = new Set<string>();
	private catalogOwner: string | undefined;

	constructor(private readonly options: AntigravityAdapterOptions) {
		super();
		this.catalog = new ModelCatalogCache(
			options.catalogStore,
			undefined,
			options.onCatalogChanged,
		);
	}

	override providerInfo(provider: string): LlmProviderInfo {
		return { id: provider, name: "Google Antigravity" };
	}

	// Drop cached catalogs after login/logout so the next list does not reuse a stale plan.
	clearAccountCatalog(account?: string): void {
		if (account === undefined) {
			this.accountCatalogsInvalidated = true;
			this.invalidatedAccounts.clear();
		} else {
			this.invalidatedAccounts.add(account);
		}
		if (account === undefined) {
			for (const cache of this.accountCatalogs.values()) {
				cache.invalidate();
			}
			this.accountCatalogs.clear();
		} else {
			this.accountCatalogs.get(account)?.invalidate();
			this.accountCatalogs.delete(account);
		}
		if (
			account === undefined ||
			this.catalogOwner === account ||
			this.catalogOwner === undefined
		) {
			this.catalogOwner = undefined;
			this.catalog.invalidate();
		}
	}

	// Default and secondary accounts each seed their own persisted catalog.
	private async catalogFor(account?: string): Promise<ModelCatalogCache> {
		const defaultKey = await this.options.tokens.defaultAccount();
		const key = account ?? defaultKey;
		if (key === undefined || key === defaultKey) {
			if (this.catalogOwner !== undefined && this.catalogOwner !== defaultKey) {
				this.catalog.invalidate();
			}
			this.catalogOwner = defaultKey;
			return this.catalog;
		}
		let cache = this.accountCatalogs.get(key);
		if (cache === undefined) {
			cache = new ModelCatalogCache(
				this.options.accountCatalogStore?.(key),
				undefined,
				this.options.onCatalogChanged,
			);
			const invalidated = this.invalidatedAccounts.delete(key);
			if (this.accountCatalogsInvalidated || invalidated) {
				cache.invalidate();
			}
			this.accountCatalogs.set(key, cache);
		}
		return cache;
	}

	override providerRetryPolicy(provider: string) {
		return subscriptionRetryPolicy(
			DEFAULT_RETRY,
			this.options.rateLimit ?? DEFAULT_RATE_LIMIT_WAIT,
			`antigravity: provider "${provider}" retryPolicy`,
		);
	}

	private staticModels(provider: string): LlmModelInfo[] {
		return this.options.models.map((model) => ({
			provider,
			id: model.id,
			name: model.name ?? model.id,
			inputModalities: model.inputModalities ?? ["text", "image"],
		}));
	}

	private fetchCatalog(
		account?: string,
		signal?: AbortSignal,
	): Promise<DiscoveredModel[]> {
		return this.options.tokens
			.session(account)
			.then((session) =>
				fetchAntigravityModels(
					session,
					this.options.runtime,
					this.options.fetchFn,
					signal,
				),
			);
	}

	override async listModels(
		provider: string,
	): Promise<readonly LlmModelInfo[]> {
		const own = await this.listOwnModels(provider, undefined, undefined, true);
		const pool = this.options.pool?.();
		if (pool === undefined) {
			return own;
		}
		const extra = await pool.modelsForProvider(provider as ProviderId);
		const seen = new Set(own.map((model) => model.id));
		// Account pools reuse the catalog row; only configured tiers are extra.
		return [...own, ...extra.filter((model) => !seen.has(model.id))];
	}

	// The provider's own catalog: union of every account, or one account when named.
	async listOwnModels(
		provider: string,
		account?: string,
		signal?: AbortSignal,
		preferCached = false,
	): Promise<readonly LlmModelInfo[]> {
		if (account === undefined) {
			const accounts = (await this.options.tokens.list()).map(
				(entry) => entry.key,
			);
			if (accounts.length === 0) {
				return [];
			}
			return unionAccountCatalogs(
				accounts,
				(key, accountSignal) =>
					this.listOwnModels(provider, key, accountSignal, preferCached),
				{
					timeoutMs: DISCOVERY_TIMEOUT_MS,
					...(signal === undefined ? {} : { signal }),
				},
			);
		}
		if ((await this.options.tokens.peek(account)) === undefined) {
			return [];
		}
		if (!this.options.discovery) {
			return this.staticModels(provider);
		}
		const catalog = await this.catalogFor(account);
		try {
			const models = await catalog.get(
				() =>
					discoverOrRetryAuth(
						(force) => this.options.tokens.session(account, force),
						catalog,
						() => this.fetchCatalog(account, signal),
					),
				preferCached,
			);
			return groupAntigravityModels(models).map((model) => ({
				provider,
				id: model.id,
				name: model.name,
				...(model.description === undefined
					? {}
					: { description: model.description }),
				inputModalities: model.inputModalities ?? ["text", "image"],
			}));
		} catch (error) {
			if (isDiscoveryAborted(error, signal)) {
				throw error;
			}
			if (isMissingOrInvalidCredential(error)) {
				return [];
			}
			const known = await catalog.resolve(() => Promise.reject(error));
			if (known !== undefined) {
				return groupAntigravityModels(known).map((model) => ({
					provider,
					id: model.id,
					name: model.name,
					inputModalities: model.inputModalities ?? ["text", "image"],
				}));
			}
			this.options.onWarn?.(
				`Antigravity model discovery failed; no verified catalog available (${errorChain(error)})`,
			);
			return [];
		}
	}

	private async discovered(
		model: string,
		account?: string,
	): Promise<DiscoveredModel | undefined> {
		if (!this.options.discovery) {
			return undefined;
		}
		const accounts =
			account === undefined
				? (await this.options.tokens.list()).map((entry) => entry.key)
				: [account];
		return discoverAcrossAccounts(accounts, async (key) => {
			const catalog = await this.catalogFor(key);
			const models = await catalog.resolve(() => this.fetchCatalog(key));
			return (
				(models === undefined
					? undefined
					: groupAntigravityModels(models).find(
							(entry) => entry.id === model,
						)) ?? models?.find((entry) => entry.id === model)
			);
		});
	}

	override async resolveModel(
		provider: string,
		model: string,
	): Promise<LlmResolvedModelInfo> {
		const pool = this.options.pool?.();
		if (
			pool !== undefined &&
			(await pool.owns(provider as ProviderId, model))
		) {
			return pool.resolveModel(provider, model);
		}
		return this.resolveOwnModel(provider, model);
	}

	// Capability resolution of the provider's own models (the pool resolves members here).
	async resolveOwnModel(
		provider: string,
		model: string,
		account?: string,
	): Promise<LlmResolvedModelInfo> {
		const discovered = await this.discovered(model, account);
		const configured = this.options.models.find((entry) => entry.id === model);
		const fixedLevel = discovered?.antigravity?.thinkingLevel?.toLowerCase();
		const fixedReasoning =
			fixedLevel === undefined
				? antigravityReasoning(model)
				: {
						efforts: [
							{
								id: ReasoningEffortId(fixedLevel),
								name: fixedLevel.charAt(0).toUpperCase() + fixedLevel.slice(1),
							},
						],
					};
		const reasoning = mergeReasoning(
			this.options.defaultEffortOf?.(model),
			discovered?.reasoning ?? fixedReasoning,
		);
		const outputLimit = discovered?.maxOutputTokens;
		const preferredMaxTokens =
			configured?.maxTokens ?? outputLimit ?? ANTIGRAVITY_DEFAULT_MAX_TOKENS;
		// Configuration may lower the default, but must not exceed a known server cap.
		const defaultMaxTokens =
			outputLimit === undefined
				? preferredMaxTokens
				: Math.min(preferredMaxTokens, outputLimit);
		return {
			provider,
			id: model,
			name: discovered?.name ?? configured?.name ?? model,
			...(discovered?.description === undefined
				? {}
				: { description: discovered.description }),
			inputModalities: discovered?.inputModalities ??
				configured?.inputModalities ?? ["text", "image"],
			context: {
				contextWindow:
					discovered?.contextWindow ??
					configured?.contextWindow ??
					ANTIGRAVITY_CONTEXT_WINDOW,
			},
			defaultMaxTokens,
			...(reasoning === undefined ? {} : { reasoning }),
		};
	}

	async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
		const pool = this.options.pool?.();
		if (
			pool !== undefined &&
			(await pool.owns(options.provider as ProviderId, options.model))
		) {
			yield* pool.stream(options);
			return;
		}
		yield* this.streamCore(options);
	}

	// Pool seam: stream through one specific account instead of the default.
	streamAccount(
		options: GenerateOptions,
		account: string,
	): AsyncIterable<StreamChunk> {
		return this.streamCore(options, account);
	}

	// Resolve a presentation id against the serving account, keeping legacy concrete ids usable.
	private async selectedOptions(
		options: GenerateOptions,
		account?: string,
	): Promise<{
		options: GenerateOptions;
		wireModel: string;
		profile?: DiscoveredModel["antigravity"];
	}> {
		if (!this.options.discovery) {
			return { options, wireModel: options.model };
		}
		const catalog = await this.catalogFor(account);
		const models = await catalog.resolve(() =>
			this.fetchCatalog(account, options.signal),
		);
		options.signal?.throwIfAborted();
		if (models === undefined) {
			throw new LlmError(
				"Antigravity model catalog is unavailable; refresh the subscription model list",
				"NO_ADAPTER",
			);
		}
		const group = groupAntigravityModels(models).find(
			(entry) => entry.id === options.model,
		);
		if (group?.variants === undefined) {
			return concreteModelSelection(options, models);
		}
		const configured = this.options.defaultEffortOf?.(options.model);
		const validDefault = group.reasoning?.efforts.some(
			(entry) => entry.id === configured,
		)
			? configured
			: group.reasoning?.defaultEffort;
		const effort = options.reasoningEffort ?? validDefault;
		const variant = selectAntigravityVariant(group, effort);
		const { reasoningEffort: _effort, ...generation } = options;
		return {
			// The variant encodes effort; do not also impose the unrelated legacy thinking budget.
			options: generation,
			wireModel: variant.id,
			...(variant.antigravity === undefined
				? {}
				: { profile: variant.antigravity }),
		};
	}

	private async *streamCore(
		options: GenerateOptions,
		account?: string,
	): AsyncIterable<StreamChunk> {
		const watchdog = idleWatchdog(
			options.signal,
			this.options.streamIdleTimeoutMs,
		);
		try {
			let session = await this.options.tokens.session(account);
			const messages = await resolveImages(
				options.messages,
				this.options.resolveAttachments?.(),
				watchdog.signal,
			);
			let selected = await this.selectedOptions(
				{ ...options, signal: watchdog.signal },
				account,
			);
			let payload = toAntigravityRequest(
				selected.options,
				messages,
				session.projectId,
				true,
				selected.wireModel,
				selected.profile,
			);
			let response = await requestAntigravityContent(
				session,
				payload,
				true,
				this.options.runtime,
				this.options.fetchFn,
				watchdog.signal,
			);
			if (response.status === 401) {
				this.clearAccountCatalog(account);
				session = await this.options.tokens.session(account, true);
				selected = await this.selectedOptions(
					{ ...options, signal: watchdog.signal },
					account,
				);
				payload = toAntigravityRequest(
					selected.options,
					messages,
					session.projectId,
					true,
					selected.wireModel,
					selected.profile,
				);
				response = await requestAntigravityContent(
					session,
					payload,
					true,
					this.options.runtime,
					this.options.fetchFn,
					watchdog.signal,
				);
			}
			if (!response.ok) {
				throw await httpLlmError(response, "Antigravity API");
			}
			if (response.body === null) {
				throw new LlmError(
					"Antigravity API returned no response body",
					EMPTY_RESPONSE_CODE,
				);
			}
			for await (const chunk of streamAntigravity(
				response.body,
				() => {
					watchdog.pulse();
				},
				this.options.resolveAttachments?.(),
				watchdog.signal,
			)) {
				yield withWireModel(chunk, selected.wireModel);
			}
		} catch (error) {
			throw mapFetchFailure("Antigravity API", error, watchdog, options.signal);
		} finally {
			watchdog.stop();
		}
	}

	// Non-stream forwarding seam used by tests and future DSH complete calls.
	async generate(options: GenerateOptions): Promise<StreamChunk[]> {
		const session = await this.options.tokens.session();
		const messages = await resolveImages(
			options.messages,
			this.options.resolveAttachments?.(),
			options.signal,
		);
		const selected = await this.selectedOptions(options);
		const response = await requestAntigravityContent(
			session,
			toAntigravityRequest(
				selected.options,
				messages,
				session.projectId,
				false,
				selected.wireModel,
				selected.profile,
			),
			false,
			this.options.runtime,
			this.options.fetchFn,
			options.signal,
		);
		if (!response.ok) {
			throw await httpLlmError(response, "Antigravity API");
		}
		return (
			await parseAntigravityResponse(
				parseAntigravityEvent(await response.json()),
				this.options.resolveAttachments?.(),
				options.signal,
			)
		).map((chunk) => withWireModel(chunk, selected.wireModel));
	}
}

/** Bind replay signatures to the effective variant, not just its presentation group. */
function withWireModel(chunk: StreamChunk, wireModel: string): StreamChunk {
	if (chunk.type !== "finish" || chunk.replayState === undefined) {
		return chunk;
	}
	const state = chunk.replayState as {
		response?: Record<string, unknown>;
		blocks?: unknown[];
	};
	return {
		...chunk,
		replayState: { ...state, response: { ...state.response, wireModel } },
	};
}

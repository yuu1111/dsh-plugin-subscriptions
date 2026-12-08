import type { Context } from "@deepseek-ai/cordis";
import type { ImageAttachmentRef } from "@deepseek-ai/dsh-attachment";
import { AttachmentId } from "@deepseek-ai/dsh-attachment";
import type { HostConnectionHandle } from "@deepseek-ai/dsh-client-connection";
import type { RpcResult } from "../core/compat.js";
import type {
	ProxyConfigView,
	ProxyDraft,
	ProxyInput,
	ProxyTestResult,
} from "../core/http.js";
import { isRecord } from "../core/is-record.js";
import { PROVIDER_IDS, type ProviderId } from "../core/provider-id.js";
import type { SpeedTier } from "../core/speed-tier.js";
import type { ProviderUsage } from "../core/usage-types.js";
import type { CliVersion } from "../providers/base/npm-cli-version.js";
import type { TrackedProvider } from "../usage/constants.js";
import {
	DASHBOARD_RANGES,
	type DashboardRange,
	type UsageDashboardPayload,
} from "../usage/dashboard-types.js";
import { UsageUnavailable } from "../usage/service.js";
import {
	type AccountUsagePayload,
	type UsageHistoryController,
	UsageQueryRejected,
} from "../usage/usage-rpc.js";
import { isTrackedProvider } from "../usage/window-classify.js";
import { VIEW_KINDS } from "../usage/window-view.js";

/**
 * Internal endpoint dispatcher used after the host authenticates an exact Fetch route.
 */
export type SubscriptionsRpcHandler = (
	endpoint: string,
	payload: unknown,
	signal: AbortSignal,
) => Promise<RpcResult<unknown>>;

/**
 * Endpoint-name prefix under the shared `/api` channel: endpoint `status`
 * is served at `/api/subscriptions-auth.status`. The browser half calls
 * `rpc.call('/api', 'subscriptions-auth.status', payload)`.
 */
export const SUBSCRIPTIONS_AUTH_PREFIX = "subscriptions-auth.";

/**
 * Every endpoint {@link dispatch} answers; each gets one exact Fetch route.
 * Kept in one place so the route table and the switch cannot drift apart.
 */
export const SUBSCRIPTIONS_AUTH_ENDPOINTS = [
	"providerSettings",
	"setProviderSettings",
	"setProviderEnabled",
	"status",
	"login",
	"manual",
	"cancel",
	"logout",
	"setDefault",
	"usage",
	"image",
	"video",
	"prepareReset",
	"consumeReset",
	"speed",
	"setSpeed",
	"proxyGet",
	"proxySet",
	"proxyTest",
	"modelDefaults",
	"setModelDefault",
	"usageDashboard",
	"accountUsage",
	"clearUsageHistory",
] as const;

/** Media types the attachment store accepts (ImageMediaType). */
const IMAGE_MEDIA_TYPES = [
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/gif",
] as const;

/**
 * Decoded image bytes returned by the `image` endpoint.
 */
export interface ImageBytesResult {
	mediaType: string;
	dataBase64: string;
}

/**
 * Decoded video bytes returned by the `video` endpoint.
 */
export interface VideoBytesResult {
	mediaType: string;
	dataBase64: string;
}

/** Bare MP4 file names the `video` endpoint accepts (no path separators). */
const VIDEO_NAME_PATTERN = /^[\w.-]+\.mp4$/;

/**
 * `speed` endpoint value: the session's choice plus the visibility list.
 */
export interface SpeedState {
	// Explicit session speed, or the subagent's model default when supplied.
	tier: SpeedTier;
	// Codex model ids whose catalog advertises a fast tier.
	fastModels: string[];
}

/**
 * Session overrides plus persisted subagent model defaults.
 */
export interface SpeedController {
	// Pass the current Codex model to resolve a subagent's default speed.
	speed(sessionId: string, model?: string): Promise<SpeedState>;
	// Set the session override and remember it for this model across restarts when supplied.
	setSpeed(sessionId: string, tier: SpeedTier, model?: string): Promise<void>;
}

/**
 * One logged-in account, as rendered by the Settings page.
 */
export interface AccountStatus {
	// Stable account key (store identity).
	key: string;
	// Display identity (email / login), when known.
	account?: string;
	// Epoch milliseconds at which the stored access token expires.
	expiresAt?: number;
	// Plan name the session carries (codex planType / claude subscriptionType), when known.
	plan?: string;
	// Whether direct (non-pool) routes serve this account.
	isDefault: boolean;
}

/**
 * Login state of one provider, as rendered by the Settings page.
 */
export interface ProviderStatus {
	// Saved picker visibility, attached by the status RPC from local preferences.
	visibleModels?: string[];
	displayName?: string;
	// False when the provider is disabled by default and requires manual opt-in.
	enabled?: boolean;
	// Whether a login attempt is currently waiting for its code.
	busy: boolean;
	// Logged-in accounts, default first.
	accounts: AccountStatus[];
	// The last login error, shown until the next success.
	detail?: string;
	// The CLI version this route presents (Codex, Claude), and where it came from.
	clientVersion?: CliVersion;
}

/**
 * How a Claude login should acquire credentials (other providers ignore it).
 */
export type LoginMethod = "oauth" | "keychain";

/**
 * Proxy config operations behind the `proxyGet/proxySet/proxyTest` endpoints.
 */
export interface ProxyConfigController {
	// Current proxy configuration (secrets omitted).
	get(): Promise<ProxyConfigView>;
	// Validate, persist, and apply one config.
	set(input: ProxyInput): Promise<ProxyConfigView>;
	// Probe one destination through the draft (unsaved) or stored proxy.
	test(payload: { url?: string; proxy?: ProxyDraft }): Promise<ProxyTestResult>;
}

/**
 * One model's default-effort picker state, as rendered by the Settings page.
 */
export interface ModelDefaultView {
	// Wire model id.
	id: string;
	// Human-readable display name.
	name: string;
	// Advertised effort levels, in catalog order (empty when the model has no reasoning).
	efforts: { id: string; name: string }[];
	// The user-configured default effort, when set.
	configured?: string;
}

/**
 * One provider's default-effort picker state.
 */
export interface ModelDefaultsCatalog {
	// The subscription provider route.
	provider: ProviderId;
	// Models the picker can configure, in catalog order.
	models: ModelDefaultView[];
}

/**
 * Provider and account preference operations behind providerSettings/setProviderSettings.
 */
export interface ProviderSettingsController {
	// Local preferences only: status must not fetch a model catalog.
	displayName?(provider: ProviderId): string | undefined;
	// Local picker selection, without triggering model discovery.
	visibleModels?(provider: ProviderId): string[] | undefined;
	// Local opt-in gate (Antigravity defaults to false).
	enabled?(provider: ProviderId): boolean;
	// Persist only the opt-in gate without overwriting other provider settings.
	setEnabled?(provider: ProviderId, enabled: boolean): Promise<void>;
	get(provider: ProviderId, force: boolean): Promise<unknown>;
	set(provider: ProviderId, settings: unknown): Promise<void>;
}

/**
 * モデルごとの既定 effort を扱う Settings 向けコントローラー
 */
export interface ModelDefaultsController {
	// Per-provider picker state for the Settings page.
	catalog(force?: boolean): Promise<ModelDefaultsCatalog[]>;
	// Set one model's configured default effort; undefined clears the override.
	set(
		provider: ProviderId,
		model: string,
		effort: string | undefined,
	): Promise<void>;
}

/**
 * Provider-agnostic auth operations the RPC handler delegates to.
 */
export interface AuthController {
	prepareReset?(account: string, signal: AbortSignal): Promise<unknown>;
	consumeReset?(
		account: string,
		ticket: string,
		signal: AbortSignal,
	): Promise<void>;
	// Current status of one provider.
	status(provider: ProviderId): Promise<ProviderStatus>;

	// Start a background login attempt.
	// @param provider - the provider route.
	// @param method - Claude only: force the OAuth browser flow or the Claude
	//   Code credential import; omitted keeps the auto behavior (import when
	//   available, else OAuth).
	// @returns the authorize URL for the user's browser; device-flow providers
	//   (copilot) also return the `userCode` the user types at that URL.
	// @throws when an attempt is already running for this provider.
	login(
		provider: ProviderId,
		method?: LoginMethod,
	): Promise<{ authorizeUrl: string; userCode?: string }>;

	// Feed a pasted callback URL or bare code into the pending attempt.
	// @throws when no attempt is pending or the input is unusable.
	manual(provider: ProviderId, input: string): Promise<void>;
	// Abort the pending attempt; a no-op when none is pending.
	cancel(provider: ProviderId): Promise<void>;
	// Delete one account's stored session.
	logout(provider: ProviderId, account: string): Promise<void>;
	// Pin the account direct (non-pool) routes serve.
	setDefault(provider: ProviderId, account: string): Promise<void>;

	// Current subscription usage of one account.
	// @param signal - caller cancellation from the RPC transport.
	// @param force - bypass a fresh cached snapshot for an honest re-check
	//   (the manual Refresh button); a live failure cooldown still applies.
	// @returns `{ supported: false }` when the provider has no usage endpoint.
	// @throws when logged out or the usage lookup fails.
	usage(
		provider: ProviderId,
		account: string,
		signal: AbortSignal,
		force?: boolean,
	): Promise<ProviderUsage>;

	// Read one image attachment's bytes for inline display.
	// @param ref - the full durable reference (`readImage` verifies against it).
	// @param signal - caller cancellation from the RPC transport.
	// @returns the media type and base64-encoded bytes.
	// @throws when no attachment service is mounted or the read fails.
	readImage(
		ref: ImageAttachmentRef,
		signal: AbortSignal,
	): Promise<ImageBytesResult>;

	// Read one generated video's bytes for inline playback.
	// @param name - bare MP4 file name inside the plugin's videos directory
	//   (validated against {@link VIDEO_NAME_PATTERN}; never a path).
	// @param signal - caller cancellation from the RPC transport.
	// @returns the media type and base64-encoded bytes.
	// @throws when the file does not exist or cannot be read.
	readVideo(name: string, signal: AbortSignal): Promise<VideoBytesResult>;
}

/**
 * Payload carried no usable provider id — an RPC client bug, not a server failure.
 */
export class BadRequest extends Error {}

/**
 * A provider the endpoint does not serve: usage statistics for Copilot.
 */
export class Unsupported extends Error {}

/** Kinds a usage query may name; whether the account reports it is checked by the controller. */
const USAGE_QUERY_KINDS: readonly string[] = VIEW_KINDS;

/**
 * Structural face of `connection.fetch.register` shared by both dsh lines.
 * The 0.1.2-alpha typings list only `GET`/`HEAD` methods and no
 * `requestBody`, while the 0.1.5 line adds `POST` plus the body mode; the
 * runtime on both lines dispatches any declared method to the exact route,
 * so the route is typed here rather than against either line's declaration.
 */
interface FetchRouteCompat {
	readonly path: string;
	readonly methods: readonly ("GET" | "HEAD" | "POST")[];
	// Buffered: the bridge aggregates the JSON body before `fetch` runs (0.1.5+; ignored earlier).
	readonly requestBody: "buffered";
	readonly fetch: (request: Request) => Promise<Response>;
}

type FetchRegisterCompat = (route: FetchRouteCompat) => () => Promise<void>;

/** Connection `client-request` envelope, as the browser rpc caller sends it. */
interface ClientRequestEnvelope {
	type: "client-request";
	rpcId: string;
	method: string;
	payload: unknown;
}

function requireRecord(payload: unknown): Record<string, unknown> {
	if (!isRecord(payload)) {
		throw new BadRequest("payload must be an object");
	}
	return payload;
}

function readField(payload: unknown, field: string): unknown {
	return isRecord(payload) ? payload[field] : undefined;
}

function readEnvelope(body: unknown): ClientRequestEnvelope | undefined {
	if (!isRecord(body)) {
		return undefined;
	}
	if (
		body.type !== "client-request" ||
		typeof body.rpcId !== "string" ||
		typeof body.method !== "string"
	) {
		return undefined;
	}
	return {
		type: "client-request",
		rpcId: body.rpcId,
		method: body.method,
		payload: body.payload,
	};
}

function serverResponse(rpcId: string, result: RpcResult<unknown>): Response {
	return Response.json({ type: "server-response", rpcId, result });
}

/**
 * Wrap one endpoint's RPC handler as an exact Fetch route: decode the
 * `client-request` envelope the browser rpc caller posts, run the handler,
 * and answer with the matching `server-response` envelope — the same wire
 * contract the dedicated-channel bridge used to apply, reproduced here so
 * `rpc.call('/api', 'subscriptions-auth.<endpoint>', payload)` keeps working
 * unchanged on the browser side.
 */
function fetchRouteFor(
	endpoint: string,
	handler: SubscriptionsRpcHandler,
): FetchRouteCompat {
	const method = `${SUBSCRIPTIONS_AUTH_PREFIX}${endpoint}`;
	return {
		path: `/api/${method}`,
		methods: ["POST"],
		requestBody: "buffered",
		fetch: async (request) => {
			if (
				request.headers
					.get("content-type")
					?.split(";", 1)[0]
					?.trim()
					.toLowerCase() !== "application/json"
			) {
				return new Response("content type must be application/json", {
					status: 415,
				});
			}
			let body: unknown;
			try {
				body = await request.json();
			} catch {
				return new Response("body is not JSON", { status: 400 });
			}
			const envelope = readEnvelope(body);
			if (envelope === undefined) {
				const rawId = (body as Record<string, unknown> | null)?.rpcId;
				return serverResponse(
					typeof rawId === "string" ? rawId : "invalid-request",
					{
						ok: false,
						error: {
							code: "gateway/bad-request",
							message: "invalid client-request message",
							details: { issues: [] },
						},
					},
				);
			}
			if (envelope.method !== method) {
				return serverResponse(envelope.rpcId, {
					ok: false,
					error: {
						code: "gateway/bad-request",
						message: `method ${JSON.stringify(envelope.method)} does not match endpoint ${JSON.stringify(method)}`,
						details: { issues: [] },
					},
				});
			}
			return serverResponse(
				envelope.rpcId,
				await handler(endpoint, envelope.payload, request.signal),
			);
		},
	};
}

function ok(value: unknown): RpcResult<unknown> {
	return { ok: true, value };
}

function failure(error: unknown): RpcResult<unknown> {
	const message = error instanceof Error ? error.message : String(error);
	if (error instanceof BadRequest || error instanceof UsageQueryRejected) {
		return {
			ok: false,
			error: { code: "bad-request", message, details: { issues: [] } },
		};
	}
	if (error instanceof Unsupported) {
		return { ok: false, error: { code: "unsupported", message, details: {} } };
	}
	if (error instanceof UsageUnavailable) {
		return { ok: false, error: { code: "unavailable", message, details: {} } };
	}
	return { ok: false, error: { code: "internal", message, details: {} } };
}

function readProvider(payload: unknown): ProviderId {
	const provider = requireRecord(payload).provider;
	if (
		typeof provider !== "string" ||
		!(PROVIDER_IDS as readonly string[]).includes(provider)
	) {
		throw new BadRequest(
			`payload.provider must be one of ${PROVIDER_IDS.join(", ")}`,
		);
	}
	return provider as ProviderId;
}

/** A subscription provider with usage statistics; Copilot is a provider without them. */
function readUsageProvider(payload: unknown): TrackedProvider {
	const provider = readProvider(payload);
	if (!isTrackedProvider(provider)) {
		throw new Unsupported(`usage statistics are not supported for ${provider}`);
	}
	return provider;
}

/**
 * 任意の空でない文字列フィールドを読む
 *
 * @param record - ペイロードのレコード
 * @param field - フィールド名
 * @returns 文字列、未指定なら undefined
 */
function readOptionalNonEmptyString(
	record: Record<string, unknown>,
	field: string,
): string | undefined {
	const value = record[field];
	if (
		value !== undefined &&
		(typeof value !== "string" || value.length === 0)
	) {
		throw new BadRequest(
			`payload.${field} must be a non-empty string when present`,
		);
	}
	return value;
}

/** Validate the `accountUsage` payload's shape; the kind and scope are checked against the account's report later. */
function readAccountUsage(payload: unknown): AccountUsagePayload {
	const provider = readUsageProvider(payload);
	const record = requireRecord(payload);
	const { kind, at } = record;
	const account = readOptionalNonEmptyString(record, "account");
	if (
		kind !== undefined &&
		(typeof kind !== "string" || !USAGE_QUERY_KINDS.includes(kind))
	) {
		throw new BadRequest(
			`payload.kind must be one of ${USAGE_QUERY_KINDS.join(", ")} when present`,
		);
	}
	const scope = readOptionalNonEmptyString(record, "scope");
	if (scope !== undefined && kind === undefined) {
		throw new BadRequest("payload.scope needs payload.kind");
	}
	if (at !== undefined && (typeof at !== "number" || !Number.isFinite(at))) {
		throw new BadRequest("payload.at must be a finite number when present");
	}
	return {
		provider,
		...(account === undefined ? {} : { account }),
		...(kind === undefined
			? {}
			: { kind: kind as NonNullable<AccountUsagePayload["kind"]> }),
		...(scope === undefined ? {} : { scope }),
		...(at === undefined ? {} : { at: at as number }),
	};
}

/**
 * ダッシュボードの任意のプロバイダー指定を読む
 *
 * @param provider - ペイロードの provider フィールド
 * @returns プロバイダー、未指定なら undefined
 */
function readDashboardProvider(
	provider: unknown,
): TrackedProvider | "all" | undefined {
	if (provider === undefined) {
		return undefined;
	}
	if (provider === "all") {
		return "all";
	}
	return readUsageProvider({ provider });
}

/** Validate the `usageDashboard` payload's optional filters and range. */
function readUsageDashboard(payload: unknown): UsageDashboardPayload {
	if (payload === undefined || payload === null) {
		return {};
	}
	if (Array.isArray(payload)) {
		throw new BadRequest("payload must be an object");
	}
	const record = requireRecord(payload);
	const { provider, range } = record;
	const parsedProvider = readDashboardProvider(provider);
	const account = readOptionalNonEmptyString(record, "account");
	if (
		range !== undefined &&
		(typeof range !== "string" ||
			!(DASHBOARD_RANGES as readonly string[]).includes(range))
	) {
		throw new BadRequest(
			`payload.range must be one of ${DASHBOARD_RANGES.join(", ")} when present`,
		);
	}
	return {
		...(parsedProvider === undefined ? {} : { provider: parsedProvider }),
		...(account === undefined ? {} : { account }),
		...(range === undefined ? {} : { range: range as DashboardRange }),
	};
}

/** `clearUsageHistory`: `'all'` or one tracked provider (Copilot is unsupported whatever `confirm` says), then `confirm: true` exactly. */
function readClearUsage(payload: unknown): TrackedProvider | "all" {
	const record = requireRecord(payload);
	const provider =
		record.provider === "all" ? "all" : readUsageProvider(payload);
	if (record.confirm !== true) {
		throw new BadRequest("payload.confirm must be true");
	}
	return provider;
}

function readString(payload: unknown, field: string): string {
	const value = readField(payload, field);
	if (typeof value !== "string" || value.length === 0) {
		throw new BadRequest(`payload.${field} must be a non-empty string`);
	}
	return value;
}

/** Validate the `setModelDefault` endpoint's payload. */
function readModelDefaultInput(payload: unknown): {
	provider: ProviderId;
	model: string;
	effort?: string;
} {
	const provider = readProvider(payload);
	const model = readString(payload, "model");
	const record = requireRecord(payload);
	let effort: string | undefined;
	if (record.effort !== undefined) {
		if (typeof record.effort !== "string" || record.effort.length === 0) {
			throw new BadRequest(
				"payload.effort must be a non-empty string when present",
			);
		}
		effort = record.effort;
	}
	return {
		provider,
		model,
		...(effort === undefined ? {} : { effort }),
	};
}

/** Validate the optional Claude login method. */
function readLoginMethod(
	payload: unknown,
	provider: ProviderId,
): LoginMethod | undefined {
	const method = readField(payload, "method");
	if (method === undefined) {
		return undefined;
	}
	if (provider !== "claude") {
		throw new BadRequest("payload.method is only valid for claude");
	}
	if (method !== "oauth" && method !== "keychain") {
		throw new BadRequest('payload.method must be "oauth" or "keychain"');
	}
	return method;
}

/** Validate the `setSpeed` endpoint's tier. */
function readSpeedTier(payload: unknown): SpeedTier {
	const tier = readField(payload, "tier");
	if (tier !== "standard" && tier !== "fast") {
		throw new BadRequest('payload.tier must be "standard" or "fast"');
	}
	return tier;
}

/** Validate the `image` endpoint's payload into a full attachment reference. */
function readImageRef(payload: unknown): ImageAttachmentRef {
	const record = requireRecord(payload);
	const attachmentId = record.attachmentId;
	if (typeof attachmentId !== "string" || attachmentId.length === 0) {
		throw new BadRequest("payload.attachmentId must be a non-empty string");
	}
	const mediaType = record.mediaType;
	if (
		typeof mediaType !== "string" ||
		!(IMAGE_MEDIA_TYPES as readonly string[]).includes(mediaType)
	) {
		throw new BadRequest(
			`payload.mediaType must be one of ${IMAGE_MEDIA_TYPES.join(", ")}`,
		);
	}
	for (const field of ["bytes", "width", "height"] as const) {
		const value = record[field];
		if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
			throw new BadRequest(`payload.${field} must be a positive integer`);
		}
	}
	const name = record.name;
	if (name !== undefined && typeof name !== "string") {
		throw new BadRequest("payload.name must be a string when present");
	}
	return {
		attachmentId: AttachmentId(attachmentId),
		mediaType: mediaType as ImageAttachmentRef["mediaType"],
		bytes: record.bytes as number,
		width: record.width as number,
		height: record.height as number,
		...(name === undefined ? {} : { name: name as string }),
	};
}

/**
 * Validate the `video` endpoint's payload into a bare file name. Rejecting
 * anything with a path separator (the pattern allows none) pins every read
 * inside the plugin's videos directory.
 */
function readVideoName(payload: unknown): string {
	const name = requireRecord(payload).name;
	if (typeof name !== "string" || !VIDEO_NAME_PATTERN.test(name)) {
		throw new BadRequest("payload.name must be a bare .mp4 file name");
	}
	return name;
}

/** Validate the usage/model catalog endpoints' optional force flag. */
function readForce(payload: unknown): boolean {
	if (!isRecord(payload)) {
		return false;
	}
	const force = payload.force;
	if (force === undefined) {
		return false;
	}
	if (typeof force !== "boolean") {
		throw new BadRequest("payload.force must be a boolean when present");
	}
	return force;
}

/** Validate the session id both speed endpoints carry. */
function readSessionId(payload: unknown): string {
	if (typeof payload !== "object" || payload === null) {
		throw new BadRequest("payload must be an object");
	}
	return readString(payload, "sessionId");
}

/**
 * 任意の文字列フィールドを読む
 *
 * @param value - フィールドの値
 * @param label - エラーメッセージに使うフィールドの表示名
 * @returns 文字列、未指定なら undefined
 */
function readOptionalString(value: unknown, label: string): string | undefined {
	if (value !== undefined && typeof value !== "string") {
		throw new BadRequest(`${label} must be a string when present`);
	}
	return value;
}

/**
 * プロキシのパスワード指定を読む
 *
 * @param value - password フィールドの値
 * @returns 文字列か null、未指定なら undefined
 */
function readOptionalPassword(value: unknown): string | null | undefined {
	if (value !== undefined && value !== null && typeof value !== "string") {
		throw new BadRequest(
			"payload.password must be a string or null when present",
		);
	}
	return value;
}

/**
 * プロキシのバイパス一覧を読む
 *
 * @param value - bypass フィールドの値
 * @returns 文字列の配列、未指定なら undefined
 */
function readOptionalBypass(value: unknown): string[] | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (
		!Array.isArray(value) ||
		value.some((entry) => typeof entry !== "string")
	) {
		throw new BadRequest(
			"payload.bypass must be an array of strings when present",
		);
	}
	return value;
}

/** Validate a `proxySet` payload into a shape `ProxyInput` accepts. */
function readProxyInput(payload: unknown): ProxyInput {
	const record = requireRecord(payload);
	if (typeof record.enabled !== "boolean") {
		throw new BadRequest("payload.enabled must be a boolean");
	}
	if (typeof record.url !== "string") {
		throw new BadRequest("payload.url must be a string");
	}
	const username = readOptionalString(record.username, "payload.username");
	const password = readOptionalPassword(record.password);
	const bypass = readOptionalBypass(record.bypass);
	return {
		enabled: record.enabled,
		url: record.url,
		...(username === undefined ? {} : { username }),
		...(password === undefined ? {} : { password }),
		...(bypass === undefined ? {} : { bypass }),
	};
}

/**
 * `proxyTest` のドラフトプロキシを読む
 *
 * @param draftRecord - payload.proxy の値
 * @returns 検証済みのドラフト
 */
function readProxyDraft(draftRecord: unknown): ProxyDraft {
	if (!isRecord(draftRecord)) {
		throw new BadRequest("payload.proxy must be an object when present");
	}
	if (typeof draftRecord.url !== "string" || draftRecord.url.length === 0) {
		throw new BadRequest("payload.proxy.url must be a non-empty string");
	}
	const username = readOptionalString(
		draftRecord.username,
		"payload.proxy.username",
	);
	const password = readOptionalString(
		draftRecord.password,
		"payload.proxy.password",
	);
	return {
		url: draftRecord.url,
		...(username === undefined ? {} : { username }),
		...(password === undefined ? {} : { password }),
	};
}

/** Validate a `proxyTest` payload (the destination URL and an optional draft). */
function readProxyTestPayload(payload: unknown): {
	url?: string;
	proxy?: ProxyDraft;
} {
	if (!isRecord(payload)) {
		return {};
	}
	const record = payload;
	const url = record.url;
	if (url === undefined && record.proxy === undefined) {
		return {};
	}
	if (url !== undefined && (typeof url !== "string" || url.length === 0)) {
		throw new BadRequest("payload.url must be a non-empty string when present");
	}
	const proxy =
		record.proxy === undefined ? undefined : readProxyDraft(record.proxy);
	return {
		...(url === undefined ? {} : { url }),
		...(proxy === undefined ? {} : { proxy }),
	};
}

/**
 * 使用量履歴コントローラーが無ければ利用不可として投げる
 *
 * @param usageHistory - 使用量履歴コントローラー
 * @returns 使用量履歴コントローラー
 */
function requireUsageHistory(
	usageHistory: UsageHistoryController | undefined,
): UsageHistoryController {
	if (usageHistory === undefined) {
		throw new UsageUnavailable("usage history is unavailable");
	}
	return usageHistory;
}

/**
 * 全プロバイダーのログイン状態を、設定の表示情報付きで返す
 *
 * @param controller - 認証コントローラー
 * @param providerSettings - プロバイダー設定コントローラー
 * @returns プロバイダーごとの状態
 */
async function providersStatus(
	controller: AuthController,
	providerSettings: ProviderSettingsController | undefined,
): Promise<{ providers: Record<string, unknown> }> {
	const entries = await Promise.all(
		PROVIDER_IDS.map(
			async (provider) =>
				[
					provider,
					await controller.status(provider).catch(
						(error: unknown) =>
							({
								busy: false,
								accounts: [],
								detail: error instanceof Error ? error.message : String(error),
							}) satisfies ProviderStatus,
					),
				] as const,
		),
	);
	return {
		providers: Object.fromEntries(
			entries.map(([provider, status]) => {
				const displayName = providerSettings?.displayName?.(provider);
				const visibleModels = providerSettings?.visibleModels?.(provider);
				const enabled = providerSettings?.enabled?.(provider);
				return [
					provider,
					{
						...status,
						...(displayName ? { displayName } : {}),
						...(visibleModels === undefined ? {} : { visibleModels }),
						...(enabled === false ? { enabled: false } : {}),
					},
				];
			}),
		),
	};
}

/**
 * 使用量履歴に関するエンドポイントを処理する
 *
 * @param endpoint - エンドポイント名
 * @param payload - リクエストのペイロード
 * @param usageHistory - 使用量履歴コントローラー
 * @returns 応答、対象外のエンドポイントなら undefined
 */
async function dispatchUsageHistory(
	endpoint: string,
	payload: unknown,
	usageHistory: UsageHistoryController | undefined,
): Promise<RpcResult<unknown> | undefined> {
	switch (endpoint) {
		case "usageDashboard": {
			const input = readUsageDashboard(payload);
			return ok(await requireUsageHistory(usageHistory).usageDashboard(input));
		}
		case "accountUsage": {
			const input = readAccountUsage(payload);
			return ok(await requireUsageHistory(usageHistory).accountUsage(input));
		}
		case "clearUsageHistory": {
			const provider = readClearUsage(payload);
			return ok(
				await requireUsageHistory(usageHistory).clearUsageHistory(provider),
			);
		}
		default:
			return undefined;
	}
}

/**
 * プロバイダー設定に関するエンドポイントを処理する
 *
 * @param endpoint - エンドポイント名
 * @param payload - リクエストのペイロード
 * @param providerSettings - プロバイダー設定コントローラー
 * @returns 応答、対象外のエンドポイントなら undefined
 */
async function dispatchProviderSettings(
	endpoint: string,
	payload: unknown,
	providerSettings: ProviderSettingsController | undefined,
): Promise<RpcResult<unknown> | undefined> {
	switch (endpoint) {
		case "providerSettings":
			if (!providerSettings) {
				throw new BadRequest("provider settings are unavailable");
			}
			return ok(
				await providerSettings.get(readProvider(payload), readForce(payload)),
			);
		case "setProviderSettings": {
			if (!providerSettings) {
				throw new BadRequest("provider settings are unavailable");
			}
			const provider = readProvider(payload);
			await providerSettings.set(provider, readField(payload, "settings"));
			return ok({ ok: true });
		}
		case "setProviderEnabled": {
			if (!providerSettings?.setEnabled) {
				throw new BadRequest("provider settings are unavailable");
			}
			const provider = readProvider(payload);
			const enabled = readField(payload, "enabled");
			if (typeof enabled !== "boolean") {
				throw new BadRequest("payload.enabled must be a boolean");
			}
			await providerSettings.setEnabled(provider, enabled);
			return ok({ ok: true });
		}
		default:
			return undefined;
	}
}

/**
 * ログインとアカウント操作に関するエンドポイントを処理する
 *
 * @param controller - 認証コントローラー
 * @param endpoint - エンドポイント名
 * @param payload - リクエストのペイロード
 * @param signal - 呼び出し元のキャンセルシグナル
 * @returns 応答、対象外のエンドポイントなら undefined
 */
async function dispatchAccount(
	controller: AuthController,
	endpoint: string,
	payload: unknown,
	signal: AbortSignal,
): Promise<RpcResult<unknown> | undefined> {
	switch (endpoint) {
		case "login": {
			const provider = readProvider(payload);
			return ok(
				await controller.login(provider, readLoginMethod(payload, provider)),
			);
		}
		case "manual": {
			const provider = readProvider(payload);
			await controller.manual(provider, readString(payload, "input"));
			return ok({ ok: true });
		}
		case "cancel":
			await controller.cancel(readProvider(payload));
			return ok({ ok: true });
		case "logout": {
			const provider = readProvider(payload);
			await controller.logout(provider, readString(payload, "account"));
			return ok({ ok: true });
		}
		case "setDefault": {
			const provider = readProvider(payload);
			await controller.setDefault(provider, readString(payload, "account"));
			return ok({ ok: true });
		}
		case "usage": {
			const provider = readProvider(payload);
			return ok(
				await controller.usage(
					provider,
					readString(payload, "account"),
					signal,
					readForce(payload),
				),
			);
		}
		default:
			return undefined;
	}
}

/**
 * リセット償還と画像・動画の読み出しに関するエンドポイントを処理する
 *
 * @param controller - 認証コントローラー
 * @param endpoint - エンドポイント名
 * @param payload - リクエストのペイロード
 * @param signal - 呼び出し元のキャンセルシグナル
 * @returns 応答、対象外のエンドポイントなら undefined
 */
async function dispatchResetAndMedia(
	controller: AuthController,
	endpoint: string,
	payload: unknown,
	signal: AbortSignal,
): Promise<RpcResult<unknown> | undefined> {
	switch (endpoint) {
		case "prepareReset":
			if (!controller.prepareReset) {
				throw new BadRequest("Reset redemption unavailable");
			}
			return ok(
				await controller.prepareReset(readString(payload, "account"), signal),
			);
		case "consumeReset":
			if (!controller.consumeReset) {
				throw new BadRequest("Reset redemption unavailable");
			}
			await controller.consumeReset(
				readString(payload, "account"),
				readString(payload, "ticket"),
				signal,
			);
			return ok({ ok: true });
		case "image":
			return ok(await controller.readImage(readImageRef(payload), signal));
		case "video":
			return ok(await controller.readVideo(readVideoName(payload), signal));
		default:
			return undefined;
	}
}

/**
 * ペイロードの任意のモデル指定を読む
 *
 * @param payload - リクエストのペイロード
 * @returns モデル id、未指定なら undefined
 */
function readOptionalModel(payload: unknown): string | undefined {
	return readField(payload, "model") === undefined
		? undefined
		: readString(payload, "model");
}

/**
 * 速度ティアに関するエンドポイントを処理する
 *
 * @param speed - 速度コントローラー
 * @param endpoint - エンドポイント名
 * @param payload - リクエストのペイロード
 * @returns 応答、対象外のエンドポイントなら undefined
 */
async function dispatchSpeed(
	speed: SpeedController,
	endpoint: string,
	payload: unknown,
): Promise<RpcResult<unknown> | undefined> {
	switch (endpoint) {
		case "speed":
			return ok(
				await speed.speed(readSessionId(payload), readOptionalModel(payload)),
			);
		case "setSpeed":
			await speed.setSpeed(
				readSessionId(payload),
				readSpeedTier(payload),
				readOptionalModel(payload),
			);
			return ok({ ok: true });
		default:
			return undefined;
	}
}

/**
 * プロキシとモデル既定値に関するエンドポイントを処理する
 *
 * @param proxy - プロキシ設定コントローラー
 * @param modelDefaults - モデル既定値コントローラー
 * @param endpoint - エンドポイント名
 * @param payload - リクエストのペイロード
 * @returns 応答、対象外のエンドポイントなら undefined
 */
async function dispatchConfig(
	proxy: ProxyConfigController | undefined,
	modelDefaults: ModelDefaultsController | undefined,
	endpoint: string,
	payload: unknown,
): Promise<RpcResult<unknown> | undefined> {
	switch (endpoint) {
		case "proxyGet":
			if (proxy === undefined) {
				throw new BadRequest("proxy configuration is unavailable");
			}
			return ok(await proxy.get());
		case "proxySet":
			if (proxy === undefined) {
				throw new BadRequest("proxy configuration is unavailable");
			}
			return ok(await proxy.set(readProxyInput(payload)));
		case "proxyTest":
			if (proxy === undefined) {
				throw new BadRequest("proxy configuration is unavailable");
			}
			return ok(await proxy.test(readProxyTestPayload(payload)));
		case "modelDefaults": {
			if (modelDefaults === undefined) {
				throw new BadRequest("model defaults are unavailable");
			}
			return ok(await modelDefaults.catalog(readForce(payload)));
		}
		case "setModelDefault":
			if (modelDefaults === undefined) {
				throw new BadRequest("model defaults are unavailable");
			}
			{
				const input = readModelDefaultInput(payload);
				await modelDefaults.set(input.provider, input.model, input.effort);
			}
			return ok({ ok: true });
		default:
			return undefined;
	}
}

async function dispatch(
	controller: AuthController,
	speed: SpeedController,
	proxy: ProxyConfigController | undefined,
	modelDefaults: ModelDefaultsController | undefined,
	endpoint: string,
	payload: unknown,
	signal: AbortSignal,
	providerSettings?: ProviderSettingsController,
	usageHistory?: UsageHistoryController,
): Promise<RpcResult<unknown>> {
	if (endpoint === "status") {
		return ok(await providersStatus(controller, providerSettings));
	}
	const result =
		(await dispatchUsageHistory(endpoint, payload, usageHistory)) ??
		(await dispatchProviderSettings(endpoint, payload, providerSettings)) ??
		(await dispatchAccount(controller, endpoint, payload, signal)) ??
		(await dispatchResetAndMedia(controller, endpoint, payload, signal)) ??
		(await dispatchSpeed(speed, endpoint, payload)) ??
		(await dispatchConfig(proxy, modelDefaults, endpoint, payload));
	if (result === undefined) {
		throw new BadRequest(`unknown /subscriptions-auth endpoint "${endpoint}"`);
	}
	return result;
}

/**
 * Register the `/subscriptions-auth` RPC channel when a host connection exists.
 *
 * @param ctx - the plugin context (headless profiles have no `connection`).
 * @param controller - the auth operations backing the endpoints.
 * @param speed - the per-session speed-tier state backing the Speed toggle.
 * @param proxy - optional proxy-config controller backing `proxyGet`/`proxySet`/`proxyTest`.
 * @param modelDefaults - optional per-model default-effort state backing `modelDefaults`/`setModelDefault`.
 * @param providerSettings - 任意のプロバイダー設定コントローラー
 * @param usageHistory - optional usage reader backing `accountUsage`/`clearUsageHistory`.
 */
export function registerAuthRpc(
	ctx: Context,
	controller: AuthController,
	speed: SpeedController,
	proxy?: ProxyConfigController,
	modelDefaults?: ModelDefaultsController,
	providerSettings?: ProviderSettingsController,
	usageHistory?: UsageHistoryController,
): void {
	ctx.inject(["connection"], (ctx) => {
		const connection = ctx.get("connection") as HostConnectionHandle;
		const handler: SubscriptionsRpcHandler = async (
			endpoint,
			payload,
			signal,
		) => {
			try {
				return await dispatch(
					controller,
					speed,
					proxy,
					modelDefaults,
					endpoint,
					payload,
					signal,
					providerSettings,
					usageHistory,
				);
			} catch (error) {
				return failure(error);
			}
		};
		for (const endpoint of SUBSCRIPTIONS_AUTH_ENDPOINTS) {
			ctx.effect(
				() =>
					(connection.fetch as { register: FetchRegisterCompat }).register(
						fetchRouteFor(endpoint, handler),
					),
				`dsh-plugin-subscriptions: /api/${SUBSCRIPTIONS_AUTH_PREFIX}${endpoint} route`,
			);
		}
	});
}

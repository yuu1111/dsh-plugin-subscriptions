import type { ImageAttachmentRef } from "@deepseek-ai/dsh-attachment";
import { AttachmentId } from "@deepseek-ai/dsh-attachment";
import { isRecord } from "../core/is-record.js";
import { PROVIDER_IDS, type ProviderId } from "../core/provider-id.js";
import type { ProxyDraft, ProxyInput } from "../core/proxy-types.js";
import type { SpeedTier } from "../core/speed-tier.js";
import type { TrackedProvider } from "../usage/constants.js";
import {
	DASHBOARD_RANGES,
	type DashboardRange,
	type UsageDashboardPayload,
} from "../usage/dashboard/dashboard-types.js";
import type { AccountUsagePayload } from "../usage/usage-rpc.js";
import { VIEW_KINDS } from "../usage/windows/view-types.js";
import { isTrackedProvider } from "../usage/windows/window-classify.js";
import { BadRequest, Unsupported } from "./rpc-errors.js";
import type { LoginMethod } from "./rpc-types.js";

/**
 * 添付ストアで受け付けるメディアタイプ（ImageMediaType）
 */
const IMAGE_MEDIA_TYPES = [
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/gif",
] as const;

/**
 * `video` エンドポイントで受け付ける MP4 のファイル名（パス区切り文字は含まない）
 */
const VIDEO_NAME_PATTERN = /^[\w.-]+\.mp4$/;

/**
 * 使用量の照会で指定できる種別
 */
const USAGE_QUERY_KINDS: readonly string[] = VIEW_KINDS;

function requireRecord(payload: unknown): Record<string, unknown> {
	if (!isRecord(payload)) {
		throw new BadRequest("payload must be an object");
	}
	return payload;
}

/**
 * ペイロードの指定フィールドの値を読む
 *
 * @param payload - リクエストのペイロード
 * @param field - フィールド名
 * @returns フィールドの値、レコードでなければ undefined
 */
export function readField(payload: unknown, field: string): unknown {
	return isRecord(payload) ? payload[field] : undefined;
}

/**
 * ペイロードのプロバイダー id を読む
 *
 * @param payload - リクエストのペイロード
 * @returns プロバイダー id
 */
export function readProvider(payload: unknown): ProviderId {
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

/**
 * 追跡対象のプロバイダー id をペイロードから読む
 *
 * @param payload - リクエストのペイロード
 * @returns 追跡対象のプロバイダー id
 */
export function readUsageProvider(payload: unknown): TrackedProvider {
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

/**
 * `accountUsage` のペイロードを検証する
 *
 * @param payload - リクエストのペイロード
 * @returns 検証済みのペイロード
 */
export function readAccountUsage(payload: unknown): AccountUsagePayload {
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

/**
 * `usageDashboard` のペイロードを検証する
 *
 * @param payload - リクエストのペイロード
 * @returns 検証済みのペイロード
 */
export function readUsageDashboard(payload: unknown): UsageDashboardPayload {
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

/**
 * `clearUsageHistory` のペイロードを検証する
 *
 * @param payload - リクエストのペイロード
 * @returns `all` か対象プロバイダー
 */
export function readClearUsage(payload: unknown): TrackedProvider | "all" {
	const record = requireRecord(payload);
	const provider =
		record.provider === "all" ? "all" : readUsageProvider(payload);
	if (record.confirm !== true) {
		throw new BadRequest("payload.confirm must be true");
	}
	return provider;
}

/**
 * ペイロードの空でない文字列フィールドを読む
 *
 * @param payload - リクエストのペイロード
 * @param field - フィールド名
 * @returns 文字列
 */
export function readString(payload: unknown, field: string): string {
	const value = readField(payload, field);
	if (typeof value !== "string" || value.length === 0) {
		throw new BadRequest(`payload.${field} must be a non-empty string`);
	}
	return value;
}

/**
 * `setModelDefault` のペイロードを検証する
 *
 * @param payload - リクエストのペイロード
 * @returns 検証済みの入力
 */
export function readModelDefaultInput(payload: unknown): {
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

/**
 * Claude のログイン方式の指定を読む
 *
 * @param payload - リクエストのペイロード
 * @param provider - プロバイダー id
 * @returns ログイン方式、未指定なら undefined
 */
export function readLoginMethod(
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

/**
 * `setSpeed` の速度ティアを読む
 *
 * @param payload - リクエストのペイロード
 * @returns 速度ティア
 */
export function readSpeedTier(payload: unknown): SpeedTier {
	const tier = readField(payload, "tier");
	if (tier !== "standard" && tier !== "fast") {
		throw new BadRequest('payload.tier must be "standard" or "fast"');
	}
	return tier;
}

/**
 * `image` のペイロードを画像添付の参照として検証する
 *
 * @param payload - リクエストのペイロード
 * @returns 画像添付の参照
 */
export function readImageRef(payload: unknown): ImageAttachmentRef {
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
 * `video` のペイロードを MP4 のファイル名として検証する
 *
 * @param payload - リクエストのペイロード
 * @returns MP4 のファイル名
 */
export function readVideoName(payload: unknown): string {
	const name = requireRecord(payload).name;
	if (typeof name !== "string" || !VIDEO_NAME_PATTERN.test(name)) {
		throw new BadRequest("payload.name must be a bare .mp4 file name");
	}
	return name;
}

/**
 * 使用量とモデルカタログの force フラグを読む
 *
 * @param payload - リクエストのペイロード
 * @returns force の指定、未指定なら false
 */
export function readForce(payload: unknown): boolean {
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

export function readBadge(payload: unknown): boolean {
	const badge = isRecord(payload) ? payload.badge : undefined;
	if (badge === undefined) {
		return false;
	}
	if (typeof badge !== "boolean") {
		throw new BadRequest("payload.badge must be a boolean when present");
	}
	return badge;
}

/**
 * 速度エンドポイントのセッション id を読む
 *
 * @param payload - リクエストのペイロード
 * @returns セッション id
 */
export function readSessionId(payload: unknown): string {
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

/**
 * `proxySet` のペイロードを `ProxyInput` として検証する
 *
 * @param payload - リクエストのペイロード
 * @returns 検証済みの入力
 */
export function readProxyInput(payload: unknown): ProxyInput {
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

/**
 * `proxyTest` のペイロードを検証する
 *
 * @param payload - リクエストのペイロード
 * @returns 宛先 URL と任意のドラフト
 */
export function readProxyTestPayload(payload: unknown): {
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
 * ペイロードの任意のモデル指定を読む
 *
 * @param payload - リクエストのペイロード
 * @returns モデル id、未指定なら undefined
 */
export function readLoginInput(payload: unknown): string | undefined {
	return readOptionalString(readField(payload, "input"), "payload.input");
}

export function readOptionalModel(payload: unknown): string | undefined {
	return readField(payload, "model") === undefined
		? undefined
		: readString(payload, "model");
}

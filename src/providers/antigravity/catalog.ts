import type { AntigravitySession } from "../../auth/session-types.js";
import type { FetchFn } from "../../core/async.js";
import { defined } from "../../core/defined.js";
import { proxiedFetch } from "../../core/http.js";
import { isRecord } from "../../core/is-record.js";
import type { DiscoveredModel } from "../base/models.js";
import {
	ANTIGRAVITY_CONTEXT_WINDOW,
	type AntigravityRuntimeConfig,
} from "./config.js";
import { callInternal } from "./http.js";
import { isAntigravityChatModel } from "./models.js";

/**
 * fetchAvailableModels が返す 1 モデル分の応答
 */
export interface AntigravityWireModel {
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

/**
 * fetchAvailableModels の応答
 */
export interface AntigravityModelsResponse {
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

/**
 * A payload with no usable `models` object keeps that member absent, which the catalog fetch reports as an error.
 *
 * @param value - 上流の応答本文
 * @returns 検証済みのモデル一覧応答
 */
export function parseModelsResponse(value: unknown): AntigravityModelsResponse {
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

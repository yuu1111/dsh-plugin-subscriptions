import { ReasoningEffortId } from "@deepseek-ai/dsh-llm";
import type { CopilotSession } from "../../auth/session-types.js";
import type { FetchFn } from "../../core/async.js";
import { proxiedFetch } from "../../core/http.js";
import { isRecord } from "../../core/is-record.js";
import { oauthEndpointError } from "../../core/oauth-error.js";
import type { DiscoveredModel } from "../base/models.js";
import { COPILOT_MODELS_URL } from "./constants.js";
import { copilotHeaders } from "./headers.js";
import { latestVsCodeVersion } from "./vscode-version.js";
import type { CopilotWire } from "./wire.js";

/** このプラグインが参照する /models カタログのエントリー項目 */
interface CopilotWireModel {
	id?: string | undefined;
	name?: string | undefined;
	model_picker_enabled?: boolean | undefined;
	policy?: { state?: string | undefined };
	supported_endpoints?: unknown[] | undefined;
	capabilities?: {
		supports?: {
			vision?: boolean | undefined;
			// Supported reasoning efforts, present only on models that reason.
			reasoning_effort?: unknown[] | null | undefined;
		};
		limits?: {
			max_context_window_tokens?: number | undefined;
			max_output_tokens?: number | undefined;
		};
	};
}

function stringField(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function numberField(value: unknown): number | undefined {
	return typeof value === "number" ? value : undefined;
}

function parseWireModel(value: unknown): CopilotWireModel | undefined {
	if (!isRecord(value)) {
		return undefined;
	}
	const policy = isRecord(value.policy) ? value.policy : undefined;
	const capabilities = isRecord(value.capabilities)
		? value.capabilities
		: undefined;
	const supports = isRecord(capabilities?.supports)
		? capabilities.supports
		: undefined;
	const limits = isRecord(capabilities?.limits)
		? capabilities.limits
		: undefined;
	const reasoningEffort = supports?.reasoning_effort;
	return {
		id: stringField(value.id),
		name: stringField(value.name),
		model_picker_enabled:
			typeof value.model_picker_enabled === "boolean"
				? value.model_picker_enabled
				: undefined,
		policy: { state: stringField(policy?.state) },
		supported_endpoints: Array.isArray(value.supported_endpoints)
			? value.supported_endpoints
			: undefined,
		capabilities: {
			supports: {
				vision:
					typeof supports?.vision === "boolean" ? supports.vision : undefined,
				reasoning_effort: Array.isArray(reasoningEffort)
					? reasoningEffort
					: undefined,
			},
			limits: {
				max_context_window_tokens: numberField(
					limits?.max_context_window_tokens,
				),
				max_output_tokens: numberField(limits?.max_output_tokens),
			},
		},
	};
}

/** Copilot API に渡す推論強度の値に対応する表示名 */
function copilotEffortName(effort: string): string {
	return effort === "xhigh"
		? "Extra High"
		: effort.charAt(0).toUpperCase() + effort.slice(1);
}

/**
 * カタログエントリーの `supports.reasoning_effort` 配列を、選択可能な推論強度に変換する
 * エンドポイントは既定値を公開しないため、こちらでも指定せず、プロバイダーの既定値を使う
 * ハーネスは推論強度 ID の重複を受け付けないため、重複と文字列以外の要素を除外する
 */
function copilotReasoning(
	entry: CopilotWireModel,
): { efforts: { id: ReasoningEffortId; name: string }[] } | undefined {
	const wire = entry.capabilities?.supports?.reasoning_effort;
	if (!Array.isArray(wire)) {
		return undefined;
	}
	const seen = new Set<string>();
	const efforts: { id: ReasoningEffortId; name: string }[] = [];
	for (const value of wire) {
		if (typeof value !== "string" || value.length === 0 || seen.has(value)) {
			continue;
		}
		seen.add(value);
		efforts.push({
			id: ReasoningEffortId(value),
			name: copilotEffortName(value),
		});
	}
	return efforts.length > 0 ? { efforts } : undefined;
}

/**
 * カタログエントリーが対応するプロトコルを調べる
 *
 * @param entry - 解析済みのカタログエントリー
 * @returns 使用する通信形式と /responses の掲載有無
 *   既知のプロトコルに対応していなければ undefined
 */
function copilotEntryWire(
	entry: CopilotWireModel,
): { wire?: CopilotWire; responsesSupported: boolean } | undefined {
	if (!Array.isArray(entry.supported_endpoints)) {
		return { responsesSupported: false };
	}
	const responsesSupported = entry.supported_endpoints.includes("/responses");
	if (entry.supported_endpoints.includes("/chat/completions")) {
		return { wire: "chat-completions", responsesSupported };
	}
	return responsesSupported
		? { wire: "responses", responsesSupported }
		: undefined;
}

/**
 * カタログの 1 エントリーを検出済みモデルに変換する
 *
 * @param entry - 解析済みのカタログエントリー
 * @param id - エントリーの検証済みモデル ID
 * @returns 変換したモデル
 *   非表示、無効、または既知のプロトコルに未対応なら undefined
 */
function toDiscoveredCopilotModel(
	entry: CopilotWireModel,
	id: string,
): DiscoveredModel | undefined {
	if (
		entry.model_picker_enabled !== true ||
		entry.policy?.state === "disabled"
	) {
		return undefined;
	}
	const endpoints = copilotEntryWire(entry);
	if (endpoints === undefined) {
		return undefined;
	}
	const { wire, responsesSupported } = endpoints;
	const reasoning = copilotReasoning(entry);
	const maxOutputTokens = entry.capabilities?.limits?.max_output_tokens;
	return {
		id,
		name:
			typeof entry.name === "string" && entry.name.length > 0 ? entry.name : id,
		...(typeof entry.capabilities?.limits?.max_context_window_tokens ===
			"number" && entry.capabilities.limits.max_context_window_tokens > 0
			? { contextWindow: entry.capabilities.limits.max_context_window_tokens }
			: {}),
		...(typeof maxOutputTokens === "number" &&
		Number.isSafeInteger(maxOutputTokens) &&
		maxOutputTokens > 0
			? { maxOutputTokens }
			: {}),
		inputModalities:
			entry.capabilities?.supports?.vision === true
				? ["text", "image"]
				: ["text"],
		...(reasoning === undefined ? {} : { reasoning }),
		...(wire === undefined ? {} : { copilotWire: wire }),
		...(responsesSupported ? { copilotResponses: true } : {}),
	};
}

/**
 * 最新の Copilot モデル一覧を取得する
 *
 * 選択欄で非表示のモデル、ポリシーで無効なモデル、
 * アダプターが扱うどちらのプロトコルにも対応しないモデルは除外する
 *
 * `/chat/completions` を掲載する
 * モデルでは Chat Completions 形式を使う
 *
 * `/responses` だけを掲載するモデル（gpt-5.6 などの
 * 新しい GPT ファミリー）では Responses 形式を使う
 *
 * リクエストを対応するエンドポイントに送れるよう、
 * 選んだ通信形式を検出済みエントリーに記録する
 *
 * 両エンドポイントを掲載するモデルでは `/responses` への
 * 対応も記録し、ツールと推論強度を併用するリクエストの送信先を {@link copilotRequestWire} が切り替える際に使う
 * カタログの画像認識対応をモデルの入力モダリティに反映し、空でない `supports.reasoning_effort` 配列は
 * 選択可能な推論強度に変換する
 *
 * エンドポイントは既定値を公開しないため、こちらでも指定しない
 *
 * @param session - 保存済みのセッション（ここでは更新せず、そのまま使う）
 * @param fetchFn - fetch の実装（テストで差し替え可能）
 * @param signal - 呼び出し元の中断シグナル（プール構築のタイムアウト）
 * @returns エンドポイントの応答順に並べた検出済みチャットモデル
 */
export async function fetchCopilotModels(
	session: CopilotSession,
	fetchFn: FetchFn = proxiedFetch,
	signal?: AbortSignal,
): Promise<DiscoveredModel[]> {
	const response = await fetchFn(COPILOT_MODELS_URL, {
		headers: {
			authorization: `Bearer ${session.accessToken}`,
			accept: "application/json",
			...copilotHeaders(false, await latestVsCodeVersion(fetchFn)),
		},
		...(signal === undefined ? {} : { signal }),
	});
	if (!response.ok) {
		throw await oauthEndpointError(response, "copilot models");
	}
	const payload: unknown = await response.json();
	if (!isRecord(payload) || !Array.isArray(payload.data)) {
		throw new Error("copilot models endpoint returned no data array");
	}
	const seen = new Set<string>();
	const discovered: DiscoveredModel[] = [];
	for (const raw of payload.data) {
		const entry = parseWireModel(raw);
		if (
			entry === undefined ||
			typeof entry.id !== "string" ||
			entry.id.length === 0 ||
			seen.has(entry.id)
		) {
			continue;
		}
		const model = toDiscoveredCopilotModel(entry, entry.id);
		if (model === undefined) {
			continue;
		}
		seen.add(entry.id);
		discovered.push(model);
	}
	// An empty catalog from a 200 response is treated as a discovery failure so
	// the adapter falls back to the static catalog instead of vanishing from
	// the picker.
	if (discovered.length === 0) {
		throw new Error("copilot models endpoint returned an empty catalog");
	}
	return discovered;
}

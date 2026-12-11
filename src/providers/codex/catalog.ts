import { attributionHeaders, ReasoningEffortId } from "@deepseek-ai/dsh-llm";
import type { CodexSession } from "../../auth/session-types.js";
import type { FetchFn } from "../../core/async.js";
import { proxiedFetch } from "../../core/http.js";
import { isRecord } from "../../core/is-record.js";
import { oauthEndpointError } from "../../core/oauth-error.js";
import type { DiscoveredModel } from "../base/models.js";
import { effortDisplayName } from "../base/models.js";
import {
	CODEX_CLIENT_VERSION,
	CODEX_FAST_SERVICE_TIER,
	CODEX_MODELS_URL,
} from "./constants.js";

const CODEX_FAST_SPEED_TIER = "fast";

/**
 * 明示的に指定したカタログ互換バージョンを、リクエストに使う前に検証する
 *
 * @param value - 検証するバージョン文字列
 * @returns 検証済みのバージョン文字列
 */
export function codexClientVersion(value = CODEX_CLIENT_VERSION): string {
	if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/.test(value)) {
		throw new Error("codexClientVersion must be a version such as 0.153.4");
	}
	return value;
}

/** このプラグインが参照する Codex `/models` のエントリー形式（codex-rs の `ModelInfo` の一部） */
interface CodexWireModel {
	slug?: string;
	display_name?: string;
	description?: string | null;
	context_window?: number | null;
	max_context_window?: number | null;
	supported_reasoning_levels?: { effort?: string; description?: string }[];
	default_reasoning_level?: string | null;
	service_tiers?: { id?: string; name?: string; description?: string }[];
	additional_speed_tiers?: string[];
	visibility?: string;
	priority?: number;
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function optionalNumber(value: unknown): number | undefined {
	return typeof value === "number" ? value : undefined;
}

function optionalNullableString(value: unknown): string | null | undefined {
	return typeof value === "string" || value === null ? value : undefined;
}

function optionalNullableNumber(value: unknown): number | null | undefined {
	return typeof value === "number" || value === null ? value : undefined;
}

/**
 * 各フィールドが想定した型で返された推論レベルだけを残す
 *
 * @param value - 応答の `supported_reasoning_levels` フィールド
 * @returns 抽出した推論レベル
 *   フィールドが配列でなければ undefined
 */
function parseReasoningLevels(
	value: unknown,
): CodexWireModel["supported_reasoning_levels"] {
	if (!Array.isArray(value)) {
		return undefined;
	}
	return value.filter(isRecord).map((level) => {
		const effort = optionalString(level.effort);
		const description = optionalString(level.description);
		return {
			...(effort === undefined ? {} : { effort }),
			...(description === undefined ? {} : { description }),
		};
	});
}

/**
 * ID が文字列として返されたサービスティアだけを残す
 *
 * @param value - 応答の `service_tiers` フィールド
 * @returns 抽出したサービスティア
 *   フィールドが配列でなければ undefined
 */
function parseServiceTiers(value: unknown): CodexWireModel["service_tiers"] {
	if (!Array.isArray(value)) {
		return undefined;
	}
	return value.filter(isRecord).map((tier) => {
		const id = optionalString(tier.id);
		return id === undefined ? {} : { id };
	});
}

/**
 * 想定した型で返されたカタログのフィールドだけを残す
 *
 * エントリーがオブジェクトでなければ undefined を返す
 */
function parseWireModel(value: unknown): CodexWireModel | undefined {
	if (!isRecord(value)) {
		return undefined;
	}
	const slug = optionalString(value.slug);
	const displayName = optionalString(value.display_name);
	const visibility = optionalString(value.visibility);
	const priority = optionalNumber(value.priority);
	const levels = parseReasoningLevels(value.supported_reasoning_levels);
	const tiers = parseServiceTiers(value.service_tiers);
	const speedTiers = Array.isArray(value.additional_speed_tiers)
		? value.additional_speed_tiers.filter(
				(tier): tier is string => typeof tier === "string",
			)
		: undefined;
	const description = optionalNullableString(value.description);
	const contextWindow = optionalNullableNumber(value.context_window);
	const maxContextWindow = optionalNullableNumber(value.max_context_window);
	const defaultLevel = optionalNullableString(value.default_reasoning_level);
	return {
		...(slug === undefined ? {} : { slug }),
		...(displayName === undefined ? {} : { display_name: displayName }),
		...(description === undefined ? {} : { description }),
		...(contextWindow === undefined ? {} : { context_window: contextWindow }),
		...(maxContextWindow === undefined
			? {}
			: { max_context_window: maxContextWindow }),
		...(levels === undefined ? {} : { supported_reasoning_levels: levels }),
		...(defaultLevel === undefined
			? {}
			: { default_reasoning_level: defaultLevel }),
		...(tiers === undefined ? {} : { service_tiers: tiers }),
		...(speedTiers === undefined ? {} : { additional_speed_tiers: speedTiers }),
		...(visibility === undefined ? {} : { visibility }),
		...(priority === undefined ? {} : { priority }),
	};
}

/**
 * カタログエントリーが高速ティアに対応しているかを判定する
 *
 * codex-rs の `ModelPreset::supports_fast_mode` と同様に、
 * `service_tiers` に高速ティアの送信用の値と一致する ID があるか、旧形式の `additional_speed_tiers` に "fast" があれば対応とみなす
 */
function supportsFastTier(entry: CodexWireModel): boolean {
	return (
		(entry.service_tiers ?? []).some(
			(tier) => tier.id === CODEX_FAST_SERVICE_TIER,
		) || (entry.additional_speed_tiers ?? []).includes(CODEX_FAST_SPEED_TIER)
	);
}

/**
 * カタログエントリーの推論強度のうち、API に送信できるもの
 *
 * "ultra" は Codex クライアントのモード
 * （最大の推論強度とサブエージェントへの自動委譲）であり、送信用の値ではない
 * Responses API に送ると HTTP 400 で拒否される
 *
 * @param entry - 解析済みのカタログエントリー
 * @returns 選択可能な推論強度
 */
function discoveredEfforts(entry: CodexWireModel) {
	return (entry.supported_reasoning_levels ?? [])
		.filter(
			(level) =>
				typeof level.effort === "string" &&
				level.effort.length > 0 &&
				level.effort !== "ultra",
		)
		.map((level) => ({
			id: ReasoningEffortId(level.effort as string),
			name: effortDisplayName(level.effort as string),
			...(level.description === undefined
				? {}
				: { description: level.description }),
		}));
}

/**
 * 検出済みモデルのコンテキストウィンドウを示すフィールド
 *
 * @param entry - 解析済みのカタログエントリー
 * @returns 応答に含まれる正のコンテキストウィンドウ値
 */
function discoveredContext(
	entry: CodexWireModel,
): Pick<DiscoveredModel, "contextWindow" | "maxContextWindow"> {
	return {
		...(typeof entry.context_window === "number" && entry.context_window > 0
			? { contextWindow: entry.context_window }
			: {}),
		...(typeof entry.max_context_window === "number" &&
		Number.isSafeInteger(entry.max_context_window) &&
		entry.max_context_window > 0
			? { maxContextWindow: entry.max_context_window }
			: {}),
	};
}

/**
 * カタログの 1 エントリーを検出済みモデルに変換する
 *
 * @param entry - 解析済みのカタログエントリー
 * @returns 変換したモデル
 *   スラッグがないか非表示なら undefined
 */
function toDiscoveredModel(entry: CodexWireModel): DiscoveredModel | undefined {
	if (typeof entry.slug !== "string" || entry.slug.length === 0) {
		return undefined;
	}
	// codex-rs ModelVisibility: only "list" is picker-visible; hide/none are
	// dropped, and an absent or unknown value is included (in doubt, include).
	if (entry.visibility === "hide" || entry.visibility === "none") {
		return undefined;
	}
	const efforts = discoveredEfforts(entry);
	const defaultLevel = entry.default_reasoning_level;
	const defaultEffort =
		typeof defaultLevel === "string" &&
		defaultLevel.length > 0 &&
		efforts.some((effort) => effort.id === ReasoningEffortId(defaultLevel))
			? ReasoningEffortId(defaultLevel)
			: undefined;
	return {
		id: entry.slug,
		name:
			typeof entry.display_name === "string" && entry.display_name.length > 0
				? entry.display_name
				: entry.slug,
		...(typeof entry.description === "string" && entry.description.length > 0
			? { description: entry.description }
			: {}),
		...discoveredContext(entry),
		...(typeof entry.priority === "number" ? { priority: entry.priority } : {}),
		...(efforts.length > 0
			? {
					reasoning: {
						efforts,
						...(defaultEffort === undefined ? {} : { defaultEffort }),
					},
				}
			: {}),
		...(supportsFastTier(entry) ? { fastTier: true } : {}),
	};
}

/**
 * セッションの認証ヘッダーを使って最新の Codex モデルカタログを取得する
 *
 * @param session - 保存済みのセッション（ここでは更新せず、そのまま使う）
 * @param fetchFn - fetch の実装（テストで差し替え可能）
 * @param signal - 呼び出し元の中断シグナル（プール構築のタイムアウト）
 * @param clientVersion - カタログの互換バージョン
 *   プラグインのバージョンではない
 * @returns 非表示のエントリーを除外し、優先順に並べた検出済みモデル
 */
export async function fetchCodexModels(
	session: CodexSession,
	fetchFn: FetchFn = proxiedFetch,
	signal?: AbortSignal,
	clientVersion = CODEX_CLIENT_VERSION,
): Promise<DiscoveredModel[]> {
	const version = codexClientVersion(clientVersion);
	const url = `${CODEX_MODELS_URL}?client_version=${encodeURIComponent(version)}`;
	const response = await fetchFn(url, {
		headers: {
			authorization: `Bearer ${session.accessToken}`,
			"chatgpt-account-id": session.accountId,
			originator: "codex_cli_rs",
			accept: "application/json",
			...attributionHeaders(),
		},
		...(signal === undefined ? {} : { signal }),
	});
	if (!response.ok) {
		throw await oauthEndpointError(response, "codex models");
	}
	const payload: unknown = await response.json();
	if (!isRecord(payload) || !Array.isArray(payload.models)) {
		throw new Error("codex models endpoint returned no models array");
	}
	const discovered: DiscoveredModel[] = [];
	for (const raw of payload.models) {
		const entry = parseWireModel(raw);
		const model = entry === undefined ? undefined : toDiscoveredModel(entry);
		if (model !== undefined) {
			discovered.push(model);
		}
	}
	discovered.sort(
		(a, b) =>
			(a.priority ?? Number.MAX_SAFE_INTEGER) -
			(b.priority ?? Number.MAX_SAFE_INTEGER),
	);
	// An empty catalog from a 200 response means the backend gated us out (e.g.
	// client_version too old): surface it as a discovery failure so the adapter
	// falls back to the static catalog instead of vanishing from the picker.
	if (discovered.length === 0) {
		throw new Error(
			`codex models endpoint returned an empty catalog (client_version ${version})`,
		);
	}
	return discovered;
}

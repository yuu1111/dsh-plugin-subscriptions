import { ReasoningEffortId } from "@deepseek-ai/dsh-llm";
import type { ClaudeSession } from "../../auth/session-types.js";
import type { FetchFn } from "../../core/async.js";
import { httpLlmError } from "../../core/errors.js";
import { proxiedFetch } from "../../core/http.js";
import { isRecord } from "../../core/is-record.js";
import type { DiscoveredModel, ModelEntry } from "../base/models.js";
import { claudeCliUserAgent, localClaudeCliVersion } from "./cli-identity.js";
import { CLAUDE_DEFAULT_MAX_TOKENS, CLAUDE_MODELS_URL } from "./constants.js";

/**
 * 未検証のペイロードで `path` に沿って入れ子のオブジェクトをたどる
 *
 * 途中にオブジェクト以外の値があれば undefined を返す
 */
function nested(value: unknown, ...path: string[]): unknown {
	let current = value;
	for (const key of path) {
		if (!isRecord(current)) {
			return undefined;
		}
		current = current[key];
	}
	return current;
}

function claudeThinkingType(
	capabilities: unknown,
): "enabled" | "adaptive" | undefined {
	if (
		nested(capabilities, "thinking", "types", "enabled", "supported") === true
	) {
		return "enabled";
	}
	if (
		nested(capabilities, "thinking", "types", "adaptive", "supported") === true
	) {
		return "adaptive";
	}
	return undefined;
}

/**
 * 推論強度の表示順
 *
 * 各モデルには、対応していると公開された段階だけを表示する
 */
const CLAUDE_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

function claudeReasoning(capabilities: unknown): DiscoveredModel["reasoning"] {
	if (nested(capabilities, "effort", "supported") !== true) {
		return undefined;
	}
	const efforts = CLAUDE_EFFORT_LEVELS.filter(
		(level) => nested(capabilities, "effort", level, "supported") === true,
	).map((level) => ({
		id: ReasoningEffortId(level),
		name: level.charAt(0).toUpperCase() + level.slice(1),
	}));
	return efforts.length > 0 ? { efforts } : undefined;
}

/**
 * エンドポイントが返したトークン上限
 *
 * 値がないか形式が不正なら undefined を返す
 */
function positiveTokenCount(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0
		? value
		: undefined;
}

/**
 * サブスクリプションのエンドポイントから最新のモデルカタログを取得する
 * `signal` で取得を中断できる
 *
 * `cliVersion` は提示する Claude Code のバージョンを解決し、
 * 省略時はローカルで決まる最低バージョンを使う
 *
 * @param session - Claude のセッション
 * @param fetchFn - 差し替え可能な fetch
 * @param signal - リクエストの中断用シグナル
 * @param cliVersion - 提示する CLI バージョンの解決関数
 * @returns 発見したモデル一覧
 */
export async function fetchClaudeModels(
	session: ClaudeSession,
	fetchFn: FetchFn = proxiedFetch,
	signal?: AbortSignal,
	cliVersion: () => Promise<string> = localClaudeCliVersion,
): Promise<DiscoveredModel[]> {
	const userAgent = claudeCliUserAgent(await cliVersion());
	const response = await fetchFn(CLAUDE_MODELS_URL, {
		headers: {
			authorization: `Bearer ${session.accessToken}`,
			"anthropic-version": "2023-06-01",
			"user-agent": userAgent,
			"anthropic-dangerous-direct-browser-access": "true",
			accept: "application/json",
		},
		...(signal === undefined ? {} : { signal }),
	});
	if (!response.ok) {
		throw await httpLlmError(response, "claude models API");
	}
	const payload: unknown = await response.json();
	const data = isRecord(payload) ? payload.data : undefined;
	if (!Array.isArray(data)) {
		throw new Error("claude models API returned an invalid catalog");
	}
	const models: DiscoveredModel[] = [];
	for (const m of data) {
		const model = claudeDiscoveredModel(m);
		if (model !== undefined) {
			models.push(model);
		}
	}
	if (models.length === 0) {
		throw new Error("claude models API returned an empty catalog");
	}
	return models;
}

/**
 * モデルカタログの 1 要素を発見済みモデルへ変換する
 *
 * @param m - 信頼できないカタログ要素
 * @returns 変換したモデル、id を持たない要素は undefined
 */
function claudeDiscoveredModel(m: unknown): DiscoveredModel | undefined {
	if (!isRecord(m) || typeof m.id !== "string") {
		return undefined;
	}
	const thinkingType = claudeThinkingType(m.capabilities);
	const reasoning = claudeReasoning(m.capabilities);
	// The endpoint advertises each model's limits; carrying them through keeps
	// the route current for models newer than the bundled catalog (#101).
	const contextWindow = positiveTokenCount(m.max_input_tokens);
	const maxOutputTokens = positiveTokenCount(m.max_tokens);
	return {
		id: m.id,
		name: typeof m.display_name === "string" ? m.display_name : m.id,
		...(contextWindow === undefined ? {} : { contextWindow }),
		...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
		...(thinkingType === undefined ? {} : { thinkingType }),
		...(reasoning === undefined ? {} : { reasoning }),
	};
}

/**
 * モデルごとの出力上限
 *
 * 設定で既定値を引き下げられるが、サーバーが公開した上限は超えない
 * ほかに値がなければ組み込みの定数を使う
 *
 * @param configured - 設定されたモデルエントリ
 * @param disc - 発見済みのモデル
 * @returns 最大出力トークン数
 */
export function claudeMaxTokens(
	configured: ModelEntry | undefined,
	disc: DiscoveredModel | undefined,
): number {
	const outputLimit = disc?.maxOutputTokens;
	const preferred =
		configured?.maxTokens ?? outputLimit ?? CLAUDE_DEFAULT_MAX_TOKENS;
	return outputLimit === undefined
		? preferred
		: Math.min(preferred, outputLimit);
}

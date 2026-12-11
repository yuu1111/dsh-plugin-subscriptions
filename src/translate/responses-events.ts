/**
 * Responses SSE のイベント型、ペイロードの検証、使用量の変換、失敗の分類
 */

import type { TokenUsage } from "@deepseek-ai/dsh-llm";
import {
	CONTEXT_WINDOW_EXCEEDED_CODE,
	isContextWindowExceededError,
	isQuotaExceededError,
	LlmError,
	QUOTA_EXCEEDED_CODE,
} from "@deepseek-ai/dsh-llm";
import { isAbsent } from "../core/is-absent.js";
import { isRecord } from "../core/is-record.js";

/**
 * この変換処理が読み取る Responses SSE イベントの型のサブセット
 */
export interface ResponsesStreamEvent {
	type: string;
	item_id?: string;

	// Position of the event's item in the response's output array. The spec
	// carries it on output_item/delta events; Copilot's adapter uses it as the
	// stable item correlator when the gateway mints fresh ids per event.
	output_index?: number;
	content_index?: number;
	summary_index?: number;
	delta?: string;
	item?: {
		type?: string;
		id?: string;
		call_id?: string;
		name?: string;
		arguments?: string;
		// Encrypted reasoning payload, present when the request asked to include it.
		encrypted_content?: string;
		// Summary parts of a completed reasoning item, when the gateway disclosed them.
		summary?: unknown[];
		// Item lifecycle status (e.g. `completed`), when present.
		status?: string;
		content?: Array<{ type?: string; text?: string }>;
	};
	response?: {
		status?: string;
		output?: NonNullable<ResponsesStreamEvent["item"]>[];
		usage?: ResponsesUsage;
		error?: { code?: string; message?: string; headers?: unknown };
		incomplete_details?: { reason?: string };
	};
	code?: string;
	message?: string;

	// Present on `error` events: the provider nests the real failure inside it
	// (`{"type":"error","error":{"code","message","headers"}}`). The top-level
	// `code`/`message` above stay for the flat shape Copilot and some gateways
	// emit, so read both.
	error?: { code?: string; message?: string; headers?: unknown };
}

/**
 * Responses の `usage` オブジェクトの構造
 */
export interface ResponsesUsage {
	input_tokens: number;
	output_tokens: number;
	input_tokens_details?: { cached_tokens?: number };
	output_tokens_details?: { reasoning_tokens?: number };
}

/**
 * Responses の使用量を、重複のないハーネスの集計値に変換する
 *
 * キャッシュ済みの入力は
 * `inputTokens` から差し引き、`cacheReadTokens` に計上する
 *
 * @param usage - `response.completed` で受け取った使用量
 * @returns ハーネス形式のトークン使用量
 */
export function mapResponsesUsage(usage: ResponsesUsage): TokenUsage {
	const cached = usage.input_tokens_details?.cached_tokens;
	const reasoning = usage.output_tokens_details?.reasoning_tokens;
	return {
		inputTokens: usage.input_tokens - (cached ?? 0),
		outputTokens: usage.output_tokens,
		...(cached !== undefined ? { cacheReadTokens: cached } : {}),
		...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
	};
}

/**
 * Responses のエラーペイロードから、プロバイダーが指定するリトライ待機時間を読み取る
 *
 * 過負荷による拒否は次の形式で届く
 * `{"error":{"code":"server_is_overloaded","headers":{"retry-after":"317","retry-after-ms":"317000"}}}`
 * リトライプラグインはリトライ可能なすべてのコードで `providerRetryAfterMs` を使う
 * （`httpLlmError` を参照）
 *
 * この値を渡すと、一律の指数バックオフではなく、
 * 上流が実際に指定した時間だけ待機する
 * @param headers - エラーペイロードに含まれる `headers` メンバー
 *   存在する場合のみ
 * @returns ミリ秒単位の待機時間
 *   ペイロードに指定がなければ undefined
 */
function retryAfterMsFromPayload(headers: unknown): number | undefined {
	if (typeof headers !== "object" || headers === null) {
		return undefined;
	}
	for (const [name, multiplier] of [
		["retry-after-ms", 1],
		["retry-after", 1000],
	] as const) {
		const raw =
			name in headers
				? Object.entries(headers).find(([key]) => key === name)?.[1]
				: undefined;
		if (typeof raw !== "number" && typeof raw !== "string") {
			continue;
		}
		const value = Number(raw);
		if (!Number.isFinite(value) || value <= 0) {
			continue;
		}
		const delay = Math.max(1, Math.round(value * multiplier));
		if (Number.isSafeInteger(delay) && delay <= 2_147_483_647) {
			return delay;
		}
	}
	return undefined;
}

/**
 * Responses の失敗ペイロードを分類し、スロー用の LlmError に変換する
 *
 * @param code - プロバイダーのエラーコード
 *   存在する場合のみ
 * @param message - プロバイダーのエラーメッセージ
 *   存在する場合のみ
 * @param headers - ペイロード内の `retry-after` を含む `headers` メンバー
 * @returns 変換後のエラー（コンテキスト上限超過、クォータ、それ以外は SERVER）
 */
export function responsesFailure(
	code: string | undefined,
	message: string | undefined,
	headers?: unknown,
): LlmError {
	const text = message ?? code ?? "the provider reported a failed response";
	const detail = `${code ?? ""} ${message ?? ""}`;
	const retryAfterMs = retryAfterMsFromPayload(headers);
	const extra =
		retryAfterMs === undefined ? {} : { providerRetryAfterMs: retryAfterMs };
	if (
		code === "context_window_exceeded" ||
		isContextWindowExceededError(detail)
	) {
		return new LlmError(text, CONTEXT_WINDOW_EXCEEDED_CODE, extra);
	}
	if (
		(code !== undefined && /insufficient|quota/i.test(code)) ||
		isQuotaExceededError(detail)
	) {
		return new LlmError(text, QUOTA_EXCEEDED_CODE, extra);
	}
	return new LlmError(text, "SERVER", extra);
}

function hasWrongType(
	record: Record<string, unknown>,
	keys: readonly string[],
	type: "string" | "number",
): boolean {
	return Object.entries(record).some(
		([key, value]) =>
			keys.includes(key) && !isAbsent(value) && typeof value !== type,
	);
}

function isStreamItem(value: unknown): boolean {
	return (
		isRecord(value) &&
		!hasWrongType(
			value,
			[
				"type",
				"id",
				"call_id",
				"name",
				"arguments",
				"encrypted_content",
				"status",
			],
			"string",
		) &&
		(isAbsent(value.summary) || Array.isArray(value.summary)) &&
		(isAbsent(value.content) || Array.isArray(value.content))
	);
}

function isStreamResponse(value: unknown): boolean {
	if (!isRecord(value) || hasWrongType(value, ["status"], "string")) {
		return false;
	}
	const { output, usage } = value;
	return (
		(isAbsent(output) ||
			(Array.isArray(output) && output.every(isStreamItem))) &&
		(isAbsent(usage) ||
			(isRecord(usage) &&
				!hasWrongType(usage, ["input_tokens", "output_tokens"], "number")))
	);
}

/**
 * {@link ResponsesStreamTranslator} が読み取るフィールドを検証する
 *
 * 失敗ペイロード
 * （`code`、`message`、`error`）は検証しない
 *
 * ゲートウェイが数値の `code` を送っても、
 * 一般的なペイロード形式エラーではなく、実際の失敗を通知する必要がある
 *
 * @param value - パース済みの SSE ペイロード
 * @returns ペイロードが Responses のストリームイベントの型に合致すれば true
 */
export function isResponsesStreamEvent(
	value: unknown,
): value is ResponsesStreamEvent {
	if (!isRecord(value) || typeof value.type !== "string") {
		return false;
	}
	return (
		!hasWrongType(value, ["item_id", "delta"], "string") &&
		!hasWrongType(
			value,
			["output_index", "content_index", "summary_index"],
			"number",
		) &&
		(isAbsent(value.item) || isStreamItem(value.item)) &&
		(isAbsent(value.response) || isStreamResponse(value.response))
	);
}

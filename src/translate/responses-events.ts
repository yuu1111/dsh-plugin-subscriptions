/**
 * Responses SSE event shapes, payload validation, usage mapping and failure
 * classification.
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
 * The subset of Responses SSE event shapes this translator reads.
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
 * Responses `usage` object shape.
 */
export interface ResponsesUsage {
	input_tokens: number;
	output_tokens: number;
	input_tokens_details?: { cached_tokens?: number };
	output_tokens_details?: { reasoning_tokens?: number };
}

/**
 * Map Responses usage to disjoint harness counts (cached input is subtracted
 * out of `inputTokens` and reported as `cacheReadTokens`).
 *
 * @param usage - wire usage from `response.completed`.
 * @returns harness token usage.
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
 * Read the provider's own backoff hint off a Responses error payload.
 *
 * Overload shedding arrives as
 * `{"error":{"code":"server_is_overloaded","headers":{"retry-after":"317","retry-after-ms":"317000"}}}`.
 * The retry plugin honours `providerRetryAfterMs` for every retryable code
 * (see `httpLlmError`), so surfacing it here replaces a blind exponential
 * backoff with the delay upstream actually asked for.
 * @param headers - the error payload's `headers` member, when present.
 * @returns the wait in ms, or undefined when the payload carried none.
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
 * Classify a Responses failure payload into a thrown LlmError.
 *
 * @param code - provider error code, when present.
 * @param message - provider error message, when present.
 * @param headers - the payload's `headers` member, carrying `retry-after`.
 * @returns the mapped error (context overflow, quota, otherwise SERVER).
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
 * Check the fields {@link ResponsesStreamTranslator} reads. Failure payloads
 * (`code`, `message`, `error`) are not checked: a gateway that sends a numeric
 * `code` must still surface its real failure, not a generic malformed-payload one.
 *
 * @param value - the parsed SSE payload.
 * @returns true when the payload is a well-typed Responses stream event.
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

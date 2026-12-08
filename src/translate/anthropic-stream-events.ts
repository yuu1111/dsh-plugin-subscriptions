import { isRecord } from "../core/is-record.js";

/**
 * The subset of Anthropic SSE event shapes this translator reads.
 */
export interface AnthropicStreamEvent {
	type: string;
	index?: number;
	message?: {
		usage?: {
			input_tokens?: number;
			output_tokens?: number;
			cache_read_input_tokens?: number;
			cache_creation_input_tokens?: number;
		};
	};
	content_block?: {
		type?: string;
		id?: string;
		name?: string;
		// `thinking` blocks: text and signature may already be present at start.
		thinking?: string;
		signature?: string;
		// `redacted_thinking` blocks: the encrypted reasoning payload.
		data?: string;
	};
	delta?: {
		type?: string;
		text?: string;
		thinking?: string;
		signature?: string;
		partial_json?: string;
		stop_reason?: string;
	};
	usage?: {
		output_tokens?: number;
		// Cumulative across server-side iterations (tool search); absent on ordinary replies.
		input_tokens?: number;
		cache_read_input_tokens?: number;
		cache_creation_input_tokens?: number;
	};
	error?: { type?: string; message?: string };
}

function pick<K extends string>(
	source: unknown,
	key: K,
	type: "string",
): { [P in K]?: string };
function pick<K extends string>(
	source: unknown,
	key: K,
	type: "number",
): { [P in K]?: number };
function pick(
	source: unknown,
	key: string,
	type: "string" | "number",
): Record<string, unknown> {
	if (!isRecord(source)) {
		return {};
	}
	const value = source[key];
	return typeof value === type ? { [key]: value } : {};
}

function parseUsage(
	value: unknown,
): NonNullable<AnthropicStreamEvent["usage"]> | undefined {
	if (!isRecord(value)) {
		return undefined;
	}
	return {
		...pick(value, "output_tokens", "number"),
		...pick(value, "input_tokens", "number"),
		...pick(value, "cache_read_input_tokens", "number"),
		...pick(value, "cache_creation_input_tokens", "number"),
	};
}

/**
 * Narrow one decoded SSE payload to the event fields the translator reads; undefined when it is not an object.
 *
 * @param value - デコード済みの SSE ペイロード
 * @returns 絞り込んだイベント(オブジェクトでなければ undefined)
 */
export function parseStreamEvent(
	value: unknown,
): AnthropicStreamEvent | undefined {
	if (!isRecord(value)) {
		return undefined;
	}
	const message = isRecord(value.message)
		? parseUsage(value.message.usage)
		: undefined;
	const contentBlock = value.content_block;
	const delta = value.delta;
	const error = value.error;
	const usage = parseUsage(value.usage);
	return {
		type: typeof value.type === "string" ? value.type : "",
		...pick(value, "index", "number"),
		...(isRecord(value.message)
			? { message: message === undefined ? {} : { usage: message } }
			: {}),
		...(isRecord(contentBlock)
			? {
					content_block: {
						...pick(contentBlock, "type", "string"),
						...pick(contentBlock, "id", "string"),
						...pick(contentBlock, "name", "string"),
						...pick(contentBlock, "thinking", "string"),
						...pick(contentBlock, "signature", "string"),
						...pick(contentBlock, "data", "string"),
					},
				}
			: {}),
		...(isRecord(delta)
			? {
					delta: {
						...pick(delta, "type", "string"),
						...pick(delta, "text", "string"),
						...pick(delta, "thinking", "string"),
						...pick(delta, "signature", "string"),
						...pick(delta, "partial_json", "string"),
						...pick(delta, "stop_reason", "string"),
					},
				}
			: {}),
		...(usage === undefined ? {} : { usage }),
		...(isRecord(error)
			? {
					error: {
						...pick(error, "type", "string"),
						...pick(error, "message", "string"),
					},
				}
			: {}),
	};
}

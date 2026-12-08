import { createHash } from "node:crypto";
import { defined } from "../../core/defined.js";
import { isRecord } from "../../core/is-record.js";
import type { ResponsesRequestInput } from "../../translate/responses.js";
import { COPILOT_UNKNOWN_TOOL_OUTCOME } from "./constants.js";

const COPILOT_CHAT_CALL_ID_MAX_LENGTH = 40;
const COPILOT_RESPONSES_CALL_ID_MAX_LENGTH = 64;
const COPILOT_CALL_ID_PREFIX = "call_";
const COPILOT_CALL_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;

/**
 * Request-local, prefix-stable, collision-safe tool-call ID normalizer.
 * Already-valid IDs matching `^[a-zA-Z0-9_-]+$` within `maxLength` are kept
 * verbatim when unused (preserving prompt-cache prefixes for all-valid
 * histories). Invalid, empty, overlong, or colliding IDs receive deterministic
 * SHA-256-derived wire IDs without altering any earlier assignment.
 */
function createCopilotCallIdNormalizer(
	maxLength: number,
): (rawId: string) => string {
	const mapping = new Map<string, string>();
	const used = new Set<string>();
	const hashLength = maxLength - COPILOT_CALL_ID_PREFIX.length;
	return (rawId: string): string => {
		const existing = mapping.get(rawId);
		if (existing !== undefined) {
			return existing;
		}
		if (
			rawId.length > 0 &&
			rawId.length <= maxLength &&
			COPILOT_CALL_ID_PATTERN.test(rawId) &&
			!used.has(rawId)
		) {
			mapping.set(rawId, rawId);
			used.add(rawId);
			return rawId;
		}
		let attempt = 0;
		let candidate: string;
		do {
			const hash = createHash("sha256");
			if (attempt > 0) {
				hash.update(String(attempt)).update("\0");
			}
			const digest = hash.update(rawId).digest("hex");
			candidate = `${COPILOT_CALL_ID_PREFIX}${digest.slice(0, hashLength)}`;
			attempt += 1;
		} while (used.has(candidate));
		mapping.set(rawId, candidate);
		used.add(candidate);
		return candidate;
	};
}

/**
 * Ensure a Chat Completions tool call's `function.arguments` is a valid JSON
 * object string. Valid JSON object strings are returned verbatim to preserve
 * prompt-cache bytes; empty, whitespace, malformed, or non-object payloads
 * degrade to `'{}'` so Copilot's Gemini/Claude bridges never fail JSON parsing.
 */
function normalizeChatToolArguments(raw: unknown): string {
	if (typeof raw !== "string") {
		return "{}";
	}
	const trimmed = raw.trim();
	if (trimmed.length === 0) {
		return "{}";
	}
	try {
		const parsed: unknown = JSON.parse(trimmed);
		if (
			typeof parsed === "object" &&
			parsed !== null &&
			!Array.isArray(parsed)
		) {
			return raw;
		}
	} catch {
		// Malformed JSON falls back to an empty JSON object string.
	}
	return "{}";
}

/** Drop empty/whitespace-only text parts from a content-part array without mutating it. */
function filterNonEmptyContentParts(parts: readonly unknown[]): unknown[] {
	return parts.filter((part) => {
		if (!isRecord(part)) {
			return false;
		}
		if (part.type === "text") {
			return typeof part.text === "string" && part.text.trim().length > 0;
		}
		return true;
	});
}

type CallIdNormalizer = ReturnType<typeof createCopilotCallIdNormalizer>;

/**
 * The content of a message without its empty parts.
 *
 * @param content - the wire content of a message
 * @returns the same value when nothing was dropped, the filtered parts
 *   otherwise, or undefined when nothing non-empty remains
 */
function nonEmptyContent(content: unknown): unknown {
	if (typeof content === "string") {
		return content.trim().length === 0 ? undefined : content;
	}
	if (Array.isArray(content)) {
		const filtered = filterNonEmptyContentParts(content);
		if (filtered.length === 0) {
			return undefined;
		}
		return filtered.length === content.length ? content : filtered;
	}
	return undefined;
}

/**
 * Normalize one assistant tool call's id and arguments.
 *
 * @param call - the wire tool call
 * @param normalizeId - the call id normalizer
 * @returns the same object when nothing changed
 */
function normalizeChatToolCall(
	call: Record<string, unknown>,
	normalizeId: CallIdNormalizer,
): Record<string, unknown> {
	const rawId = typeof call.id === "string" ? call.id : "";
	const nextId = normalizeId(rawId);
	const fn = isRecord(call.function) ? call.function : undefined;
	const nextArgs =
		fn === undefined ? undefined : normalizeChatToolArguments(fn.arguments);
	const idChanged = nextId !== call.id;
	const argsChanged = fn !== undefined && nextArgs !== fn.arguments;
	if (!idChanged && !argsChanged) {
		return call;
	}
	return {
		...call,
		id: nextId,
		...(fn === undefined
			? {}
			: { function: argsChanged ? { ...fn, arguments: nextArgs } : fn }),
	};
}

/**
 * Clean one assistant message.
 *
 * @param message - the wire assistant message
 * @param normalizeId - the call id normalizer
 * @returns the cleaned message, or undefined when it is dropped
 */
function cleanAssistantMessage(
	message: Record<string, unknown>,
	normalizeId: CallIdNormalizer,
): Record<string, unknown> | undefined {
	const rawCalls = Array.isArray(message.tool_calls)
		? (message.tool_calls as Record<string, unknown>[])
		: undefined;
	if (rawCalls === undefined || rawCalls.length === 0) {
		const next = nonEmptyContent(message.content);
		if (next === undefined) {
			return undefined;
		}
		return next === message.content ? message : { ...message, content: next };
	}
	const normalizedCalls = rawCalls.map((call) =>
		normalizeChatToolCall(call, normalizeId),
	);
	const callsChanged = normalizedCalls.some(
		(call, index) => call !== rawCalls[index],
	);
	return callsChanged ? { ...message, tool_calls: normalizedCalls } : message;
}

/**
 * Clean one wire message.
 *
 * @param message - the wire message
 * @param normalizeId - the call id normalizer
 * @returns the cleaned message, or undefined when it is dropped
 */
function cleanChatMessage(
	message: Record<string, unknown>,
	normalizeId: CallIdNormalizer,
): Record<string, unknown> | undefined {
	const role = message.role;
	if (role === "user" || role === "developer") {
		const next = nonEmptyContent(message.content);
		if (next === undefined) {
			return undefined;
		}
		return role === "user" && next === message.content
			? message
			: { ...message, role: "user", content: next };
	}
	if (role === "tool") {
		if (typeof message.tool_call_id !== "string") {
			return undefined;
		}
		const nextId = normalizeId(message.tool_call_id);
		return nextId === message.tool_call_id
			? message
			: { ...message, tool_call_id: nextId };
	}
	if (role === "assistant") {
		return cleanAssistantMessage(message, normalizeId);
	}
	return message;
}

/**
 * Append one assistant tool-call batch's answers after its assistant message.
 *
 * @param out - receives the answers in call order, then the deferred messages
 * @param cleaned - the cleaned messages
 * @param start - the index after the assistant message
 * @param toolCalls - the batch's tool calls
 * @returns the index after the batch
 */
function appendToolBatch(
	out: Record<string, unknown>[],
	cleaned: readonly Record<string, unknown>[],
	start: number,
	toolCalls: readonly Record<string, unknown>[],
): number {
	const expectedOrder: string[] = [];
	for (const call of toolCalls) {
		if (typeof call.id === "string" && !expectedOrder.includes(call.id)) {
			expectedOrder.push(call.id);
		}
	}
	const matchedTools: Record<string, unknown>[] = [];
	const answered = new Set<string>();
	const deferred: Record<string, unknown>[] = [];
	let index = start;
	while (index < cleaned.length && cleaned[index]?.role !== "assistant") {
		const next = defined(cleaned[index], "cleaned[index] is missing");
		if (next.role !== "tool") {
			deferred.push(next);
		} else if (
			typeof next.tool_call_id === "string" &&
			expectedOrder.includes(next.tool_call_id) &&
			!answered.has(next.tool_call_id)
		) {
			answered.add(next.tool_call_id);
			matchedTools.push(next);
		}
		index += 1;
	}
	out.push(...matchedTools);
	for (const id of expectedOrder) {
		if (!answered.has(id)) {
			out.push({
				role: "tool",
				tool_call_id: id,
				content: COPILOT_UNKNOWN_TOOL_OUTCOME,
			});
		}
	}
	out.push(...deferred);
	return index;
}

/**
 * Regroup every tool answer behind its assistant batch and drop orphans.
 *
 * @param cleaned - the cleaned messages
 * @returns the regrouped messages
 */
function regroupToolMessages(
	cleaned: readonly Record<string, unknown>[],
): Record<string, unknown>[] {
	const out: Record<string, unknown>[] = [];
	let index = 0;
	while (index < cleaned.length) {
		const current = defined(cleaned[index], "cleaned[index] is missing");
		index += 1;
		if (current.role === "tool") {
			// Orphan tool result with no preceding assistant tool_calls batch.
			continue;
		}
		out.push(current);
		const toolCalls =
			current.role === "assistant" && Array.isArray(current.tool_calls)
				? (current.tool_calls as Record<string, unknown>[])
				: undefined;
		if (toolCalls !== undefined && toolCalls.length > 0) {
			index = appendToolBatch(out, cleaned, index, toolCalls);
		}
	}
	return out;
}

/**
 * Request-local sanitization and reconciliation for Copilot `/chat/completions`
 * messages. Durable history and the pure `toChatMessages` translator stay
 * unchanged; this boundary repair ensures cross-provider histories (e.g.
 * Codex → Copilot Gemini/Claude) satisfy Copilot gateway invariants:
 * 1. Drop empty-text-only `assistant` (no `tool_calls`) and `user` messages
 *    (e.g. silent `{ type: 'text', text: '' }` blocks from Responses).
 * 2. Downgrade `developer` messages to `user` so non-OpenAI Copilot models do
 *    not reject them on hosts that do not strip them upstream.
 * 3. Normalize `tool_calls[].function.arguments` to valid JSON object strings.
 * 4. Normalize `tool_call_id`s (`^[a-zA-Z0-9_-]+$`, ≤40 chars) deterministically
 *    and prefix-stably without collisions.
 * 5. Regroup every `role: 'tool'` answering an `assistant.tool_calls` batch
 *    immediately after that assistant message, deferring spliced non-`tool`
 *    messages (e.g. `goal` / `model-selection` context injections) until after
 *    the contiguous `tool` run; synthesize unknown-outcome `role: 'tool'`
 *    messages for missing call IDs and drop orphan/duplicate `role: 'tool'`
 *    messages.
 *
 * @param messages - translated Chat Completions wire messages.
 * @returns sanitized wire messages ready for Copilot `/chat/completions`.
 */
export function sanitizeCopilotChatMessages(
	messages: readonly Record<string, unknown>[],
): Record<string, unknown>[] {
	const normalizeId = createCopilotCallIdNormalizer(
		COPILOT_CHAT_CALL_ID_MAX_LENGTH,
	);
	const cleaned: Record<string, unknown>[] = [];
	for (const message of messages) {
		const next = cleanChatMessage(message, normalizeId);
		if (next !== undefined) {
			cleaned.push(next);
		}
	}
	return regroupToolMessages(cleaned);
}

/**
 * Collect the call ids of the calls and of the outputs of a Responses input.
 *
 * @param items - normalized Responses input items
 * @returns the ids of the calls and outputs, and whether an output id repeats
 */
function collectResponsesCallIds(items: ResponsesRequestInput["input"]): {
	calls: Set<string>;
	outputs: Set<string>;
	hasDuplicateOutput: boolean;
} {
	const calls = new Set<string>();
	const outputs = new Set<string>();
	let hasDuplicateOutput = false;
	for (const item of items) {
		if (typeof item.call_id !== "string") {
			continue;
		}
		if (item.type === "function_call") {
			calls.add(item.call_id);
		} else if (item.type === "function_call_output") {
			hasDuplicateOutput ||= outputs.has(item.call_id);
			outputs.add(item.call_id);
		}
	}
	return { calls, outputs, hasDuplicateOutput };
}

/**
 * Give every call exactly one output: drop orphan and duplicate outputs and
 * insert an unknown-outcome output behind each call missing one.
 *
 * @param items - normalized Responses input items
 * @param calls - the ids of the calls
 * @param missing - the ids of the calls without an output; consumed here
 * @returns the balanced items
 */
function balanceResponsesItems(
	items: ResponsesRequestInput["input"],
	calls: ReadonlySet<string>,
	missing: Set<string>,
): ResponsesRequestInput["input"] {
	const balanced: ResponsesRequestInput["input"] = [];
	const emittedOutputs = new Set<string>();
	for (const item of items) {
		if (item.type === "function_call_output") {
			if (
				typeof item.call_id === "string" &&
				calls.has(item.call_id) &&
				!emittedOutputs.has(item.call_id)
			) {
				emittedOutputs.add(item.call_id);
				balanced.push(item);
			}
			continue;
		}
		balanced.push(item);
		if (
			item.type === "function_call" &&
			typeof item.call_id === "string" &&
			missing.delete(item.call_id)
		) {
			emittedOutputs.add(item.call_id);
			balanced.push({
				type: "function_call_output",
				call_id: item.call_id,
				output: COPILOT_UNKNOWN_TOOL_OUTCOME,
			});
		}
	}
	return balanced;
}

/**
 * Request-local normalization and tool-call reconciliation for Copilot
 * `/responses` input items: bounds/sanitizes `call_id`s (`^[a-zA-Z0-9_-]+$`,
 * ≤64 chars, prefix-stable and collision-safe), inserts an unknown-outcome
 * `function_call_output` immediately after any `function_call` missing one,
 * and drops orphan or duplicate `function_call_output` items.
 *
 * @param input - translated Responses input items.
 * @returns sanitized and balanced Responses input items.
 */
export function sanitizeCopilotResponsesInput(
	input: ResponsesRequestInput["input"],
): ResponsesRequestInput["input"] {
	const normalizeId = createCopilotCallIdNormalizer(
		COPILOT_RESPONSES_CALL_ID_MAX_LENGTH,
	);
	const normalized = input.map((item) => {
		if (
			(item.type === "function_call" || item.type === "function_call_output") &&
			typeof item.call_id === "string"
		) {
			const nextId = normalizeId(item.call_id);
			return nextId === item.call_id ? item : { ...item, call_id: nextId };
		}
		return item;
	});
	const { calls, outputs, hasDuplicateOutput } =
		collectResponsesCallIds(normalized);
	const missing = new Set([...calls].filter((callId) => !outputs.has(callId)));
	if (
		missing.size === 0 &&
		!hasDuplicateOutput &&
		[...outputs].every((callId) => calls.has(callId))
	) {
		return normalized;
	}
	return balanceResponsesItems(normalized, calls, missing);
}

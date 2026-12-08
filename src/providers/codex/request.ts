import { createHash } from "node:crypto";
import type { GenerateOptions } from "@deepseek-ai/dsh-llm";
import { LlmError } from "@deepseek-ai/dsh-llm";
import type { CompatibleMessage as Message } from "../../core/compat.js";
import { ToolCallId } from "../../core/compat.js";
import type { ResponsesRequestInput } from "../../translate/responses.js";
import { toResponsesTools } from "../../translate/responses.js";
import { CODEX_FAST_SERVICE_TIER } from "./constants.js";

/** Default instruction when the request carries no system prompt. */
const DEFAULT_CODEX_INSTRUCTIONS =
	"You are Codex, a coding agent based on GPT-5. " +
	"Help the user with their software engineering tasks.";

const CODEX_CALL_ID_MAX_LENGTH = 64;
const CODEX_CALL_ID_PREFIX = "call_";

/**
 * Bound tool-call ids at the Codex wire boundary without changing the shared
 * Responses translation used by Grok. Short ids stay verbatim. Oversized ids
 * become deterministic hashes, and every id already present in this request
 * is reserved first so a generated id cannot collide with a legitimate short
 * one (or another oversized id).
 */
function normalizeCodexCallIds(
	input: ResponsesRequestInput["input"],
): ResponsesRequestInput["input"] {
	const mapping = new Map<string, string>();
	const used = new Set<string>();
	const callId = (item: Record<string, unknown>): string | undefined =>
		(item.type === "function_call" || item.type === "function_call_output") &&
		typeof item.call_id === "string"
			? item.call_id
			: undefined;

	for (const item of input) {
		const id = callId(item);
		if (id !== undefined && id.length <= CODEX_CALL_ID_MAX_LENGTH) {
			mapping.set(id, id);
			used.add(id);
		}
	}

	for (const item of input) {
		const id = callId(item);
		if (id === undefined || mapping.has(id)) {
			continue;
		}
		let attempt = 0;
		let normalized: string;
		do {
			const hash = createHash("sha256");
			if (attempt > 0) {
				hash.update(String(attempt)).update("\0");
			}
			const digest = hash.update(id).digest("hex");
			normalized = `${CODEX_CALL_ID_PREFIX}${digest.slice(0, CODEX_CALL_ID_MAX_LENGTH - CODEX_CALL_ID_PREFIX.length)}`;
			attempt += 1;
		} while (used.has(normalized));
		mapping.set(id, normalized);
		used.add(normalized);
	}

	return input.map((item) => {
		const id = callId(item);
		if (id === undefined) {
			return item;
		}
		const normalized = mapping.get(id) ?? id;
		return normalized === id ? item : { ...item, call_id: normalized };
	});
}

/**
 * Text marking a repaired tool output as an unknown outcome; the model must verify before retrying.
 */
export const CODEX_UNKNOWN_TOOL_OUTCOME =
	"The tool call has no recorded result. Its outcome is unknown; verify external state before retrying any operation that may have side effects.";

/**
 * Collect the call ids of the calls and of the outputs of a Responses input.
 *
 * @param input - normalized Responses input items
 * @returns the ids of the `function_call` and `function_call_output` items
 */
function collectToolCallIds(input: ResponsesRequestInput["input"]): {
	calls: Set<string>;
	outputs: Set<string>;
} {
	const calls = new Set<string>();
	const outputs = new Set<string>();
	for (const item of input) {
		if (typeof item.call_id !== "string") {
			continue;
		}
		if (item.type === "function_call") {
			calls.add(item.call_id);
		} else if (item.type === "function_call_output") {
			outputs.add(item.call_id);
		}
	}
	return { calls, outputs };
}

/**
 * Reconcile one Responses input's tool-call pairing after id normalization:
 * every `function_call` gets an output and every `function_call_output`
 * matches a call. Missing outputs become error-style outputs whose text marks
 * the outcome unknown; orphan outputs are dropped. Duplicate calls of one id
 * receive exactly one repair output. The request is local repair only: the
 * durable history stays authoritative and unchanged.
 *
 * @param input - normalized Responses input items.
 * @returns the same array when already balanced, otherwise a repaired array.
 */
export function reconcileResponsesToolCalls(
	input: ResponsesRequestInput["input"],
): ResponsesRequestInput["input"] {
	const { calls, outputs } = collectToolCallIds(input);
	const missing = new Set([...calls].filter((callId) => !outputs.has(callId)));
	if (missing.size === 0 && [...outputs].every((callId) => calls.has(callId))) {
		return input;
	}
	const balanced: ResponsesRequestInput["input"] = [];
	for (const item of input) {
		if (
			item.type === "function_call_output" &&
			(typeof item.call_id !== "string" || !calls.has(item.call_id))
		) {
			continue;
		}
		balanced.push(item);
		if (
			item.type === "function_call" &&
			typeof item.call_id === "string" &&
			missing.delete(item.call_id)
		) {
			balanced.push({
				type: "function_call_output",
				call_id: item.call_id,
				output: CODEX_UNKNOWN_TOOL_OUTCOME,
			});
		}
	}
	return balanced;
}

/**
 * The `reasoning.effort` wire value for a selected effort. Codex's "ultra" is
 * a client-side selection (max reasoning plus proactive sub-agent delegation)
 * that the Codex CLI itself lowers to `max` at the Responses API boundary;
 * the backend answers HTTP 400 to a literal `ultra`. Discovery no longer
 * lists it, but an effort saved before that change may still arrive here.
 *
 * @param effort - 内部の推論強度名
 * @returns API に送る推論強度名
 */
export function codexWireEffort(effort: string): string {
	return effort === "ultra" ? "max" : effort;
}

/**
 * The Responses request body for one generation. A fast-tier request (the
 * composer Speed toggle, the codex CLI's fast mode) carries
 * `service_tier: priority`; the tier field is omitted entirely otherwise,
 * matching the CLI (it never sends an explicit standard tier).
 *
 * @param options - 生成オプション
 * @param resolved - 解決済みのリクエスト入力
 * @param fast - 高速ティアを使うか
 * @returns Responses API のリクエスト本文
 */
export function codexRequestBody(
	options: GenerateOptions,
	resolved: ResponsesRequestInput,
	fast: boolean,
): Record<string, unknown> {
	return {
		model: options.model,
		instructions: resolved.instructions ?? DEFAULT_CODEX_INSTRUCTIONS,
		input: reconcileResponsesToolCalls(normalizeCodexCallIds(resolved.input)),
		// Omit tool controls for tool-less requests, matching the other adapters.
		// This is request-shape consistency, not a claim that Codex rejects the
		// controls when no tools are supplied.
		...(options.tools !== undefined && options.tools.length > 0
			? {
					tools: toResponsesTools(options.tools, { strict: false }),
					tool_choice: "auto",
					parallel_tool_calls: true,
				}
			: {}),
		...(options.reasoningEffort !== undefined
			? {
					reasoning: {
						effort: codexWireEffort(String(options.reasoningEffort)),
						summary: "auto",
					},
				}
			: {}),
		store: false,
		stream: true,
		include: ["reasoning.encrypted_content"],
		...(options.sessionId !== undefined
			? { prompt_cache_key: String(options.sessionId) }
			: {}),
		...(fast ? { service_tier: CODEX_FAST_SERVICE_TIER } : {}),
	};
}

/**
 * Adapt the current harness's first-class tool messages at the Codex boundary.
 *
 * @param messages - 元のメッセージ列
 * @returns Codex 向けに射影したメッセージ列
 */
export function projectCodexMessages(messages: readonly Message[]): Message[] {
	return messages.map((message) => {
		if (String(message.role) !== "tool") {
			return message;
		}
		const current = message as Message & {
			toolCallId?: string;
			isError?: boolean;
		};
		const callId =
			current.toolCallId ??
			(current.source?.kind === "tool"
				? String(current.source.callId)
				: undefined);
		if (callId === undefined) {
			throw new LlmError("Codex tool result has no call id", "INVALID_REQUEST");
		}
		return {
			...(message.id === undefined ? {} : { id: message.id }),
			role: "user",
			source: { kind: "tool", callId: ToolCallId(callId) },
			content: [
				{
					type: "tool-result",
					toolCallId: ToolCallId(callId),
					content: [...message.content],
					...(current.isError === undefined
						? {}
						: { isError: current.isError }),
				},
			],
		};
	});
}

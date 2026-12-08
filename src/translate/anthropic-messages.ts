import type { Hash } from "node:crypto";
import { LlmError } from "@deepseek-ai/dsh-llm";
import { ToolCallId } from "../core/compat.js";
import { defined } from "../core/defined.js";
import {
	CACHE_BLOCK_STRIDE,
	cacheControl,
	MESSAGE_CACHE_BREAKPOINTS,
	type PromptCacheTtl,
	SYSTEM_REMINDER_CLOSE,
	SYSTEM_REMINDER_OPEN,
} from "./anthropic-cache.js";
import {
	hashBlock,
	isThinkingBlock,
	prefixDigest,
	prefixHash,
	toolUseWireBlock,
} from "./anthropic-digest.js";
import { conversationStart } from "./anthropic-system.js";
import {
	type ReplayHistory,
	replayHistory,
	selectThinking,
	type ThinkingReplayContext,
} from "./anthropic-thinking.js";
import { anthropicToolIds, toolMessageCallId } from "./anthropic-tool-ids.js";
import type { AnthropicMessage, ThinkingBinding } from "./anthropic-types.js";
import type {
	ResolvedToolResultBlock,
	TranslatableBlock,
	TranslatableMessage,
} from "./resolved.js";

/**
 * The messages to send, plus the binding the response to them must record.
 */
export interface AnthropicMessagesAssembly {
	messages: AnthropicMessage[];
	binding: ThinkingBinding;
	// How many thinking / redacted_thinking blocks are replayed.
	replayedThinking: number;
}

/** Preserve native image blocks, retaining the existing text-only wire shape. */
function toolResultContent(
	block: ResolvedToolResultBlock,
): string | Record<string, unknown>[] {
	if (
		!block.content.some((part) => part.type === "image" && "dataBase64" in part)
	) {
		return block.content
			.map((part) => (part.type === "text" ? part.text : ""))
			.join("");
	}
	const content: Record<string, unknown>[] = [];
	for (const part of block.content) {
		if (part.type === "text" && part.text.length > 0) {
			content.push({ type: "text", text: part.text });
		}
		if (part.type === "image" && "dataBase64" in part) {
			content.push({
				type: "image",
				source: {
					type: "base64",
					media_type: part.mediaType,
					data: part.dataBase64,
				},
			});
		}
	}
	return content;
}

/**
 * Move a user message's `tool_result` blocks into one contiguous run at the
 * front, preserving the relative order of both groups.
 *
 * Anthropic answers every `tool_use` against the blocks that *lead* the next
 * message, so a block of any other kind before or between the results reads
 * as a call left unanswered and the request is rejected. The harness merges
 * everything queued for one user turn into a single message, and a parallel
 * tool batch arrives as one result message per call, so any context spliced
 * mid-batch lands between two results. Restoring the run here keeps that
 * independent of delivery order. Order *among* the results does not matter.
 * @param message - one assembled user message, reordered in place.
 */
function leadWithToolResults(message: AnthropicMessage): void {
	const firstOther = message.content.findIndex(
		(block) => block.type !== "tool_result",
	);
	if (firstOther === -1) {
		return;
	}
	if (
		!message.content
			.slice(firstOther)
			.some((block) => block.type === "tool_result")
	) {
		return;
	}
	message.content = [
		...message.content.filter((block) => block.type === "tool_result"),
		...message.content.filter((block) => block.type !== "tool_result"),
	];
}

/** One wire message under assembly, with the responses that started in it. */
interface WorkingMessage {
	role: "user" | "assistant";
	content: Record<string, unknown>[];
	responses: number[];
}

/**
 * Turn one history content block into its wire block.
 *
 * @param message - the message holding the block.
 * @param block - the content block.
 * @param position - the block's position in the message.
 * @param ctx - the history, tool-id mapping and placeholder registry of the request.
 * @returns the wire block, or undefined when nothing is sent for it.
 */
function toWireBlock(
	message: TranslatableMessage,
	block: TranslatableBlock,
	position: number,
	ctx: {
		role: "user" | "assistant";
		slots: Map<number, number> | undefined;
		toolId: (id: string) => string;
		placeholders: Map<Record<string, unknown>, number>;
	},
): Record<string, unknown> | undefined {
	switch (block.type) {
		case "reasoning": {
			const candidate = ctx.slots?.get(position);
			if (candidate === undefined) {
				return undefined;
			}
			const placeholder: Record<string, unknown> = { type: "thinking" };
			ctx.placeholders.set(placeholder, candidate);
			return placeholder;
		}
		case "text":
			if (block.text.trim().length === 0) {
				return undefined;
			}
			return {
				type: "text",
				text:
					message.role === "system"
						? `${SYSTEM_REMINDER_OPEN}${block.text}${SYSTEM_REMINDER_CLOSE}`
						: block.text,
			};
		case "tool-call":
			return ctx.role === "assistant"
				? toolUseWireBlock(block, ctx.toolId)
				: {
						type: "text",
						text: `[tool call ${block.name}: ${block.arguments}]`,
					};
		case "tool-result":
			return {
				type: "tool_result",
				tool_use_id: ctx.toolId(String(block.toolCallId)),
				content: toolResultContent(block),
				...(block.isError === true ? { is_error: true } : {}),
			};
		case "image":
			// An unresolved ImageBlock carries only an attachment reference; the
			// adapter resolves images before translation, so this is skipped.
			return "dataBase64" in block
				? {
						type: "image",
						source: {
							type: "base64",
							media_type: block.mediaType,
							data: block.dataBase64,
						},
					}
				: undefined;
		default:
			// Unknown blocks carry nothing the Messages API accepts.
			return undefined;
	}
}

/**
 * Turn a tool-role message into its `tool_result` wire block.
 *
 * @param message - the tool-role message.
 * @param toolId - maps a stored tool-call id to its wire id.
 * @returns the wire block.
 */
function toolResultWireBlock(
	message: TranslatableMessage,
	toolId: (id: string) => string,
): Record<string, unknown> {
	const id = toolMessageCallId(message);
	if (id === undefined) {
		throw new LlmError("tool result has no call id", "INVALID_REQUEST");
	}
	return {
		type: "tool_result",
		tool_use_id: toolId(id),
		content: toolResultContent({
			type: "tool-result",
			toolCallId: ToolCallId(id),
			content: message.content,
		}),
		...(message.isError === true ? { is_error: true } : {}),
	};
}

/**
 * Lead a user message with its tool results, leaving other roles alone.
 *
 * @param message - one assembled message, reordered in place.
 * @returns the same message.
 */
function withLeadingToolResults(message: AnthropicMessage): AnthropicMessage {
	if (message.role === "user") {
		leadWithToolResults(message);
	}
	return message;
}

/**
 * Add blocks to the last wire message when it has the same role, else start a new message.
 *
 * @param out - the wire messages so far, extended in place.
 * @param role - the role of the blocks.
 * @param blocks - the wire blocks to add.
 * @returns true when a new message was started.
 */
function appendWireBlocks(
	out: AnthropicMessage[],
	role: "user" | "assistant",
	blocks: Record<string, unknown>[],
): boolean {
	const last = out[out.length - 1];
	// A merged block is not where its response started when it was produced,
	// so the response's prefix cannot match.
	if (last !== undefined && last.role === role) {
		last.content.push(...blocks);
		return false;
	}
	out.push({ role, content: blocks });
	return true;
}

/**
 * Turn the history into wire messages, merging consecutive same-role ones.
 *
 * @param messages - ordered conversation messages.
 * @param history - the replay metadata of the history; response records get their wire message index.
 * @param toolId - maps a stored tool-call id to its wire id.
 * @param placeholders - receives the placeholder block of each replayable thinking block.
 * @returns the wire messages.
 */
function buildWireMessages(
	messages: readonly TranslatableMessage[],
	history: ReplayHistory,
	toolId: (id: string) => string,
	placeholders: Map<Record<string, unknown>, number>,
): AnthropicMessage[] {
	const out: AnthropicMessage[] = [];
	const start = conversationStart(messages);
	for (const [index, message] of messages.entries()) {
		// A leading system message is an opening instruction; toAnthropicSystem
		// owns those. A later one rides here so the cached prefix ahead of it
		// stays byte-identical.
		if (message.role === "system" && index < start) {
			continue;
		}
		const role: "user" | "assistant" =
			message.role === "assistant" ? "assistant" : "user";
		if (message.role === "tool") {
			appendWireBlocks(out, "user", [toolResultWireBlock(message, toolId)]);
			continue;
		}
		const ctx = { role, slots: history.slots.get(index), toolId, placeholders };
		const blocks = message.content
			.map((block, position) => toWireBlock(message, block, position, ctx))
			.filter((block) => block !== undefined);
		if (blocks.length === 0) {
			continue;
		}
		const response = history.responseOf.get(index);
		if (appendWireBlocks(out, role, blocks) && response !== undefined) {
			defined(
				history.responses[response],
				"response record is missing",
			).wireMessage = out.length - 1;
		}
	}
	return out.map(withLeadingToolResults);
}

/**
 * Compute the prefix digest at each response's start and return the hash of the whole request.
 *
 * @param working - the wire messages as currently assembled.
 * @param history - the replay metadata; each response's `prefixHere` is rewritten.
 * @param placeholders - placeholder blocks, which are left out of the prefix.
 * @param base - the request-level prefix.
 * @returns the hash covering every message.
 */
function hashPrefixes(
	working: readonly WorkingMessage[],
	history: ReplayHistory,
	placeholders: ReadonlyMap<Record<string, unknown>, number>,
	base: string,
): Hash {
	const hash = prefixHash(base);
	for (const response of history.responses) {
		delete response.prefixHere;
	}
	for (const message of working) {
		const digest = prefixDigest(hash);
		for (const responseIndex of message.responses) {
			defined(
				history.responses[responseIndex],
				"response record is missing",
			).prefixHere = digest;
		}
		hash.update(`\u0002${message.role}`);
		for (const block of message.content) {
			if (!placeholders.has(block)) {
				hashBlock(hash, message.role, block);
			}
		}
	}
	return hash;
}

/**
 * Drop unchosen thinking, omit messages left empty and merge newly adjacent same-role messages.
 *
 * @param working - the wire messages as currently assembled.
 * @param placeholders - placeholder blocks and their candidate indexes.
 * @param chosen - the candidate indexes to send.
 * @returns the compacted messages and whether any message was omitted.
 */
function compactWorking(
	working: readonly WorkingMessage[],
	placeholders: ReadonlyMap<Record<string, unknown>, number>,
	chosen: ReadonlySet<number>,
): { next: WorkingMessage[]; droppedEmpty: boolean } {
	let droppedEmpty = false;
	const next: WorkingMessage[] = [];
	for (const message of working) {
		const remaining = message.content.filter((block) => {
			const candidate = placeholders.get(block);
			return candidate === undefined || chosen.has(candidate);
		});
		if (remaining.length === 0) {
			droppedEmpty = true;
			continue;
		}
		const previous = next[next.length - 1];
		if (previous !== undefined && previous.role === message.role) {
			previous.content.push(...message.content);
			if (previous.role === "user") {
				leadWithToolResults(previous);
			}
		} else {
			next.push({
				role: message.role,
				content: message.content,
				responses: message.responses,
			});
		}
	}
	return { next, droppedEmpty };
}

/**
 * Replace each placeholder by its signed thinking block, or drop it when unchosen.
 *
 * @param working - the settled wire messages.
 * @param placeholders - placeholder blocks and their candidate indexes.
 * @param chosen - the candidate indexes to send.
 * @param history - the replay metadata holding the candidates.
 * @returns the final messages, the thinking blocks replayed and the digest of the last one.
 */
function resolvePlaceholders(
	working: readonly WorkingMessage[],
	placeholders: ReadonlyMap<Record<string, unknown>, number>,
	chosen: ReadonlySet<number>,
	history: ReplayHistory,
): { messages: AnthropicMessage[]; replayed: number; prev: string | null } {
	let prev: string | null = null;
	let replayed = 0;
	const messages: AnthropicMessage[] = working.map((message) => ({
		role: message.role,
		content: message.content.flatMap((block) => {
			const candidate = placeholders.get(block);
			if (candidate === undefined) {
				return [block];
			}
			if (!chosen.has(candidate)) {
				return [];
			}
			const entry = history.candidates[candidate];
			if (entry === undefined) {
				throw new LlmError(
					"thinking replay candidate is missing",
					"INVALID_REQUEST",
				);
			}
			replayed += 1;
			prev = entry.digest;
			return [entry.block];
		}),
	}));
	return { messages, replayed, prev };
}

/**
 * Convert harness messages into Anthropic messages. Consecutive same-role
 * messages merge into one message with multiple content blocks; tool results
 * arrive as user messages with `tool_result` blocks, which a merged user
 * message keeps in one leading run ({@link leadWithToolResults}); system-role
 * messages before the conversation starts are handled by
 * {@link toAnthropicSystem} and skipped here, while a later one rides in
 * place as a user-role `<system-reminder>` block.
 * Images must arrive pre-resolved ({@link TranslatableMessage}); an
 * unresolved ImageBlock is skipped because its bytes are unreachable here.
 *
 * Reasoning blocks are replayed as signed `thinking` / `redacted_thinking`
 * blocks, in their original position, only for responses of the request's
 * own route and model whose binding still holds ({@link selectThinking}):
 * the prefix each was produced after is computed here from the request being
 * built, so a changed system prompt, tool set or earlier message drops the
 * thinking that depended on it while the rest of the history is sent as before.
 *
 * Tool-call ids the Messages API refuses, such as the OpenAI Codex route's
 * `call_…|fc_…`, go out in an accepted form that is the same on every request
 * ({@link anthropicToolIds}); accepted ids and the stored history are unchanged.
 *
 * @param messages - ordered conversation messages with resolved images.
 * @param replay - the request's route, model and request-level prefix;
 * omitted, no reasoning is replayed.
 * @returns the messages and the binding the response to them must record.
 */
export function assembleAnthropicMessages(
	messages: readonly TranslatableMessage[],
	replay?: ThinkingReplayContext,
): AnthropicMessagesAssembly {
	const history = replayHistory(messages, replay);
	const toolId = anthropicToolIds(messages);
	/** Placeholder object of each candidate, so the final position is known before choosing. */
	const placeholders = new Map<Record<string, unknown>, number>();
	const out = buildWireMessages(messages, history, toolId, placeholders);
	// The prefix of every position: the request base, then each message's role
	// and its non-thinking blocks, cache markers aside. If dropping unchosen
	// thinking leaves a thinking-only assistant message empty, omit it, merge any
	// newly adjacent same-role messages, and recompute prefixes so later turns
	// bind to the actual compacted wire sequence rather than an empty message.
	let working: WorkingMessage[] = out.map((message) => ({
		role: message.role,
		content: message.content,
		responses: [],
	}));
	for (const [responseIndex, response] of history.responses.entries()) {
		if (response.wireMessage !== undefined) {
			working[response.wireMessage]?.responses.push(responseIndex);
		}
	}
	let chosen = new Set<number>();
	let hash = prefixHash(replay?.base ?? "");
	for (;;) {
		hash = hashPrefixes(working, history, placeholders, replay?.base ?? "");
		chosen = selectThinking(history, replay);
		const { next, droppedEmpty } = compactWorking(
			working,
			placeholders,
			chosen,
		);
		if (!droppedEmpty) {
			break;
		}
		working = next;
	}
	const resolved = resolvePlaceholders(working, placeholders, chosen, history);
	return {
		messages: resolved.messages,
		binding: {
			prefix: prefixDigest(hash),
			prev: replay?.disabled === true ? null : resolved.prev,
			...(replay?.disabled === true ? { reset: true as const } : {}),
		},
		replayedThinking: resolved.replayed,
	};
}

/**
 * Convert harness messages into Anthropic messages ({@link assembleAnthropicMessages}).
 *
 * @param messages - ordered conversation messages with resolved images.
 * @param replay - the request's route, model and request-level prefix; omitted, no reasoning is replayed.
 * @returns Anthropic messages in conversation order.
 */
export function toAnthropicMessages(
	messages: readonly TranslatableMessage[],
	replay?: ThinkingReplayContext,
): AnthropicMessage[] {
	return assembleAnthropicMessages(messages, replay).messages;
}

/**
 * Mark the conversation's cache breakpoints in place: the last content block,
 * then one every {@link CACHE_BLOCK_STRIDE} blocks backwards, {@link
 * MESSAGE_CACHE_BREAKPOINTS} in total.
 *
 * The history is append-only, so the block one request marks last is
 * byte-identical in the next — that entry is what the next request reads.
 * Marks are counted across the flattened block sequence, not per message,
 * because the lookback window Anthropic walks counts blocks the same way.
 *
 * Anthropic rejects a `cache_control` on a `thinking` or `redacted_thinking`
 * block (HTTP 400), so a mark that would land on one moves to the nearest
 * earlier block that can carry it; the prefix it caches still includes the
 * thinking block, which the next mark's lookback spans either way.
 *
 * @param messages - assembled Anthropic messages, marked in place.
 * @param ttl - cache lifetime for every mark; defaults to five minutes.
 */
export function markMessageCache(
	messages: readonly AnthropicMessage[],
	ttl?: PromptCacheTtl,
): void {
	const blocks = messages.flatMap((message) => message.content);
	let floor = blocks.length;
	for (let mark = 0; mark < MESSAGE_CACHE_BREAKPOINTS; mark++) {
		let at = Math.min(blocks.length - 1 - mark * CACHE_BLOCK_STRIDE, floor - 1);
		let block = blocks[at];
		while (block !== undefined && isThinkingBlock(block)) {
			at -= 1;
			block = blocks[at];
		}
		if (block === undefined) {
			return;
		}
		block.cache_control = cacheControl(ttl);
		floor = at;
	}
}

import type { LlmError } from "@deepseek-ai/dsh-llm";
import { replayDigest, responseContentDigest } from "./anthropic-digest.js";
import type {
	AnthropicReplayResponse,
	ThinkingBinding,
} from "./anthropic-types.js";
import type { TranslatableMessage } from "./resolved.js";

/**
 * How one request replays thinking: the route and concrete model it targets
 * and the {@link requestBaseDigest} of its own `system` and `tools`.
 *
 * This plugin conservatively replays thinking only to the same concrete
 * provider, account and model that produced it (the account through
 * {@link streamAccountWithReplay}). Some models support cross-model thinking
 * replay; this plugin does not enable it.
 */
export interface ThinkingReplayContext {
	provider: string;
	model: string;
	base: string;
	// Send no thinking at all: the one-time fallback after the API refused replayed thinking.
	disabled?: boolean;
}

/** One stored reasoning block that could be replayed. */
interface ThinkingCandidate {
	// The wire block to send.
	block: Record<string, unknown>;
	digest: string;
	// The thinking block it followed when produced; null for none.
	predecessor: string | null;
	// Index into {@link ReplayHistory.responses}.
	response: number;
}

/** One stored response of this route and model with a readable envelope. */
interface StoredResponse {
	binding: Partial<ThinkingBinding>;
	// The response's own content is what it was when its thinking was produced.
	contentIntact: boolean;
	// Running prefix digest where the response starts in this request (set while assembling).
	prefixHere?: string;
	// Index of the wire message holding the response's first block (set while assembling).
	wireMessage?: number;
}

/**
 * 1 つの履歴についての、1 つのリクエスト向けリプレイメタデータ
 */
export interface ReplayHistory {
	responses: StoredResponse[];
	candidates: ThinkingCandidate[];
	// Response index of each assistant message (by message index) that has an envelope.
	responseOf: Map<number, number>;
	// Candidate index of each replayable reasoning block, by message index then content position.
	slots: Map<number, Map<number, number>>;
}

/** The envelope of one assistant message, once it is known to belong to this route and model. */
interface ReadableEnvelope {
	binding: Partial<ThinkingBinding>;
	contentIntact: boolean;
	entries: unknown[];
}

/**
 * Read the replay envelope of an assistant message of the request's own route
 * and model.
 *
 * @param message - one history message.
 * @param replay - the request's route and model.
 * @returns the readable envelope, or undefined when the message has none.
 */
function readEnvelope(
	message: TranslatableMessage,
	replay: ThinkingReplayContext,
): ReadableEnvelope | undefined {
	if (message.role !== "assistant") {
		return undefined;
	}
	const source = message.source;
	if (
		source?.kind !== "model" ||
		source.provider !== replay.provider ||
		source.model !== replay.model
	) {
		return undefined;
	}
	const state = source.replayState;
	if (state === null || typeof state !== "object") {
		return undefined;
	}
	const envelope = state as { response?: unknown; blocks?: unknown };
	const response = envelope.response as
		| Partial<AnthropicReplayResponse>
		| null
		| undefined;
	if (
		response === null ||
		typeof response !== "object" ||
		response.kind !== "anthropic" ||
		response.version !== 2
	) {
		return undefined;
	}
	const entries = envelope.blocks;
	if (!Array.isArray(entries) || entries.length !== message.content.length) {
		return undefined;
	}
	const binding: Partial<ThinkingBinding> = {
		...(typeof response.prefix === "string" ? { prefix: response.prefix } : {}),
		...(response.prev === null || typeof response.prev === "string"
			? { prev: response.prev }
			: {}),
		...(response.reset === true ? { reset: true as const } : {}),
	};
	return {
		binding,
		contentIntact:
			typeof response.content === "string" &&
			response.content === responseContentDigest(message.content),
		entries,
	};
}

/**
 * Build the wire block and digest one stored reasoning entry replays as.
 *
 * @param entry - the stored replay entry of the block.
 * @param text - the reasoning text as received.
 * @returns the wire block and its digest, or undefined for an unsigned block.
 */
function replayWire(
	entry: Record<string, unknown> | null | undefined,
	text: string,
): { wire: Record<string, unknown>; digest: string } | undefined {
	if (entry === null || typeof entry !== "object") {
		return undefined;
	}
	if (typeof entry.redactedData === "string" && entry.redactedData.length > 0) {
		return {
			wire: { type: "redacted_thinking", data: entry.redactedData },
			digest: replayDigest(entry.redactedData),
		};
	}
	if (typeof entry.signature === "string" && entry.signature.length > 0) {
		// The text goes back exactly as it was received, with its signature.
		return {
			wire: { type: "thinking", thinking: text, signature: entry.signature },
			digest: replayDigest(entry.signature),
		};
	}
	return undefined;
}

/**
 * Register the replayable reasoning blocks of one response as candidates.
 *
 * @param history - the history under assembly, extended in place.
 * @param message - the assistant message.
 * @param envelope - the message's readable envelope.
 * @param responseIndex - the index of the message's response record.
 * @returns the candidate index of each replayable block, by content position.
 */
function registerCandidates(
	history: ReplayHistory,
	message: TranslatableMessage,
	envelope: ReadableEnvelope,
	responseIndex: number,
): Map<number, number> {
	// The first thinking block followed whatever the request sent last; each
	// later one follows the previous thinking block of the same response.
	let predecessor: string | null | undefined = envelope.binding.prev;
	const slots = new Map<number, number>();
	for (const [position, block] of message.content.entries()) {
		if (block.type !== "reasoning") {
			continue;
		}
		const replayable = replayWire(
			envelope.entries[position] as Record<string, unknown> | null | undefined,
			block.text,
		);
		if (replayable !== undefined && predecessor !== undefined) {
			slots.set(
				position,
				history.candidates.push({
					block: replayable.wire,
					digest: replayable.digest,
					predecessor,
					response: responseIndex,
				}) - 1,
			);
		}
		// An unsigned block breaks the chain: nothing after it in this response can be placed.
		predecessor = replayable?.digest;
	}
	return slots;
}

/**
 * 履歴に保存されたリプレイメタデータを読み取る
 * 対象はリクエスト自身のルートとモデルの応答だけ
 *
 * @param messages - 履歴のメッセージ
 * @param replay - リクエストのルートとモデル(未指定ならメタデータは空)
 * @returns 履歴のリプレイメタデータ
 */
export function replayHistory(
	messages: readonly TranslatableMessage[],
	replay: ThinkingReplayContext | undefined,
): ReplayHistory {
	const history: ReplayHistory = {
		responses: [],
		candidates: [],
		responseOf: new Map(),
		slots: new Map(),
	};
	if (replay === undefined) {
		return history;
	}
	for (const [messageIndex, message] of messages.entries()) {
		const envelope = readEnvelope(message, replay);
		if (envelope === undefined) {
			continue;
		}
		const index =
			history.responses.push({
				binding: envelope.binding,
				contentIntact: envelope.contentIntact,
			}) - 1;
		history.responseOf.set(messageIndex, index);
		const slots = registerCandidates(history, message, envelope, index);
		if (slots.size > 0) {
			history.slots.set(messageIndex, slots);
		}
	}
	return history;
}

/**
 * Whether a candidate may still be sent: its response is not older than a
 * refusal, its content is intact, and its prefix matches this request.
 *
 * @param history - the replay metadata of the history.
 * @param barrier - index of the newest response recording a refusal, or -1.
 * @param index - the candidate index.
 * @returns true when the candidate can be sent.
 */
function usableCandidate(
	history: ReplayHistory,
	barrier: number,
	index: number,
): boolean {
	const candidate = history.candidates[index];
	const response =
		candidate === undefined ? undefined : history.responses[candidate.response];
	if (candidate === undefined || response === undefined) {
		return false;
	}
	return (
		candidate.response >= barrier &&
		response.contentIntact &&
		response.binding.prefix !== undefined &&
		response.binding.prefix === response.prefixHere
	);
}

/**
 * Index of the newest candidate whose digest equals a recorded predecessor.
 *
 * @param history - the replay metadata of the history.
 * @param at - the candidate the search starts below.
 * @param predecessor - the digest to find.
 * @returns the candidate index, or -1 when none matches.
 */
function findPredecessor(
	history: ReplayHistory,
	at: number,
	predecessor: string,
): number {
	for (let earlier = at - 1; earlier >= 0; earlier--) {
		if (history.candidates[earlier]?.digest === predecessor) {
			return earlier;
		}
	}
	return -1;
}

/**
 * Pick the thinking blocks to send.
 *
 * The API accepts a replayed block only when its prefix is what it was when the
 * block was produced, and when the thinking block sent right before it is the
 * one it followed. The blocks kept must be an unbroken run of the original
 * sequence: the oldest or the newest may be left out, a middle one may not,
 * and one left out must stay out, because later blocks were produced without
 * it. So the run starts at the newest block whose prefix still matches and
 * follows each block's recorded predecessor backwards, stopping at the first
 * block that is missing, changed, or older than a refusal.
 *
 * @param history - the replay metadata of the history.
 * @param replay - the request's route and model; omitted, nothing is sent.
 * @returns the candidate indexes to send.
 */
export function selectThinking(
	history: ReplayHistory,
	replay: ThinkingReplayContext | undefined,
): Set<number> {
	const chosen = new Set<number>();
	if (replay === undefined || replay.disabled === true) {
		return chosen;
	}
	const barrier = history.responses.findLastIndex(
		(response) => response.binding.reset === true,
	);
	const usable = (index: number): boolean =>
		usableCandidate(history, barrier, index);
	let at = history.candidates.findLastIndex((_, index) => usable(index));
	while (at >= 0) {
		chosen.add(at);
		const current = history.candidates[at];
		if (current === undefined) {
			break;
		}
		const predecessor = current.predecessor;
		if (predecessor === null) {
			break;
		}
		const previous = findPredecessor(history, at, predecessor);
		at = previous !== -1 && usable(previous) ? previous : -1;
	}
	return chosen;
}

/**
 * Whether an HTTP failure is the API refusing a replayed thinking block:
 * "messages.N.content.M: Invalid signature in thinking block" (a
 * signature it cannot verify, or one bound to a different prefix) or an
 * invalid `redacted_thinking` payload. Resending the same body fails the same
 * way; dropping the replayed thinking does not.
 *
 * @param error - 判定対象の失敗
 * @returns 再送した thinking ブロックの拒否なら true
 */
export function isRefusedThinkingError(error: LlmError): boolean {
	return (
		error.failure.status === 400 &&
		/Invalid `(?:signature|data)` in `(?:redacted_)?thinking` block/.test(
			error.message,
		)
	);
}

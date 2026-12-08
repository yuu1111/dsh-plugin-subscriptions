import type { ToolSchema } from "@deepseek-ai/dsh-llm";
import { LlmError } from "@deepseek-ai/dsh-llm";
import type {
	ResolvedToolResultBlock,
	TranslatableMessage,
} from "./resolved.js";
import { withToolResultImages } from "./resolved.js";

/**
 * Assembled `instructions` + `input` pair for one Responses request.
 */
export interface ResponsesRequestInput {
	instructions?: string;
	input: Record<string, unknown>[];
}

/**
 * One COMPLETED reasoning output item captured off a response, replayed as
 * the complete item on a later request of the same conversation. The
 * Responses input schema does not treat a reasoning item's `id` or
 * `summary` as optional — a bare `{ type, encrypted_content }` is not a
 * valid input item — so the capture keeps the item's gateway id (as it
 * arrived on the done event), its summary parts, its status, and the
 * encrypted payload. `encrypted_content` is the only required field here:
 * items without one are simply never captured.
 */
export interface ReasoningReplayItem {
	type: "reasoning";
	// The item's gateway id as it arrived on the done event.
	id?: string;
	// Summary parts, passed through when the gateway disclosed them.
	summary?: unknown[];
	// Item lifecycle status, passed through when present (typically `completed`).
	status?: string;
	// Encrypted reasoning payload; the reason the item is worth replaying.
	encrypted_content: string;
}

/** Flatten a tool result's content to plain text for `function_call_output`. */
function toolResultText(block: ResolvedToolResultBlock): string {
	return block.content
		.map((part) => (part.type === "text" ? part.text : ""))
		.join("");
}

/**
 * 直近に再送した推論アイテム配列の参照
 */
interface ReplayState {
	last: readonly ReasoningReplayItem[] | undefined;
}

/**
 * Responses 入力の組み立て対象になる 1 メッセージ
 */
type InputMessage = ReturnType<typeof withToolResultImages>[number];

/**
 * role=tool のメッセージを function_call_output アイテムへ変換する
 *
 * @param message - ツール結果のメッセージ
 * @returns function_call_output アイテム
 */
function toolMessageOutput(message: InputMessage): Record<string, unknown> {
	const callId =
		message.toolCallId ??
		message.tool_call_id ??
		(message.source?.kind === "tool"
			? String(message.source.callId)
			: undefined);
	if (callId === undefined) {
		throw new LlmError("tool result has no call id", "INVALID_REQUEST");
	}
	return {
		type: "function_call_output",
		call_id: callId,
		output: message.content
			.map((block) => (block.type === "text" ? block.text : ""))
			.join(""),
	};
}

/**
 * ツール呼び出しの前に置く推論アイテムを入力へ追加する 同じ配列は 1 度だけ再送する
 *
 * @param input - 追加先の入力アイテム列
 * @param encrypted - 呼び出しに対応する推論アイテム
 * @param replay - 直近に再送した配列の参照
 */
function appendReasoningReplay(
	input: Record<string, unknown>[],
	encrypted: readonly ReasoningReplayItem[] | undefined,
	replay: ReplayState,
): void {
	if (encrypted === undefined || encrypted === replay.last) {
		return;
	}
	for (const item of encrypted) {
		input.push({
			type: "reasoning",
			...(item.id === undefined ? {} : { id: item.id }),
			...(item.summary === undefined ? {} : { summary: item.summary }),
			...(item.status === undefined ? {} : { status: item.status }),
			encrypted_content: item.encrypted_content,
		});
	}
	replay.last = encrypted;
}

/**
 * user / assistant メッセージのブロックを Responses の入力アイテムへ変換して追加する
 *
 * @param input - 追加先の入力アイテム列
 * @param message - 変換するメッセージ
 * @param reasoningFor - 呼び出し ID から推論アイテムを引く関数
 * @param replay - 直近に再送した配列の参照
 */
function appendMessageItems(
	input: Record<string, unknown>[],
	message: InputMessage,
	reasoningFor:
		| ((callId: string) => readonly ReasoningReplayItem[] | undefined)
		| undefined,
	replay: ReplayState,
): void {
	const role = message.role;
	let content: Record<string, unknown>[] = [];
	const flushMessage = (): void => {
		if (content.length === 0) {
			return;
		}
		input.push({ type: "message", role, content });
		content = [];
	};
	for (const block of message.content) {
		switch (block.type) {
			case "text":
				content.push({
					type: role === "assistant" ? "output_text" : "input_text",
					text: block.text,
				});
				break;
			case "tool-call":
				flushMessage();
				appendReasoningReplay(input, reasoningFor?.(String(block.id)), replay);
				input.push({
					type: "function_call",
					call_id: String(block.id),
					name: block.name,
					arguments: block.arguments,
				});
				break;
			case "tool-result":
				flushMessage();
				input.push({
					type: "function_call_output",
					call_id: String(block.toolCallId),
					output: toolResultText(block),
				});
				break;
			case "image":
				if ("dataBase64" in block) {
					content.push({
						type: "input_image",
						image_url: `data:${block.mediaType};base64,${block.dataBase64}`,
					});
				}
				// An unresolved ImageBlock carries only an attachment reference; the
				// adapter resolves images before translation, so this is skipped.
				break;
			default:
				// reasoning's text form is not replayed (encrypted replay rides
				// reasoningFor), unknown blocks.
				break;
		}
	}
	flushMessage();
}

/**
 * Convert harness messages into Responses `instructions` + `input` items.
 * System-role messages become `instructions`; an explicit `system` argument
 * wins over them when both exist. Reasoning blocks are never replayed in
 * their text form: a Responses model continuing past a tool call needs its
 * reasoning back as the provider's completed reasoning items (id, summary,
 * and the ENCRYPTED payload), so `reasoningFor` may resolve per-call
 * captured items, replayed ahead of the matching function_call item. Images
 * must arrive pre-resolved
 * ({@link TranslatableMessage}); an unresolved ImageBlock is skipped because
 * its bytes are unreachable here.
 *
 * @param messages - ordered conversation messages with resolved images.
 * @param system - explicit system prompt, which takes precedence.
 * @param reasoningFor - resolves one tool call id to the COMPLETED reasoning
 *   items captured for it (id, summary, status, encrypted payload), replayed
 *   ahead of the matching function_call item, when the adapter kept them.
 * @returns request fields ready to merge into the request body.
 */
export function toResponsesInput(
	messages: readonly TranslatableMessage[],
	system?: string,
	reasoningFor?: (callId: string) => readonly ReasoningReplayItem[] | undefined,
): ResponsesRequestInput {
	const input: Record<string, unknown>[] = [];
	const systemTexts: string[] = [];
	// [2026-08-23]-[reasoning models lose their chain of thought across a tool
	// round trip unless the completed reasoning items ride back in; dedupe by
	// ARRAY REFERENCE so parallel calls of one response (which share one array
	// instance) replay the items once, before the first of them]
	const replay: ReplayState = { last: undefined };
	for (const message of withToolResultImages(messages)) {
		if (message.role === "system") {
			for (const block of message.content) {
				if (block.type === "text") {
					systemTexts.push(block.text);
				}
			}
			continue;
		}
		// Current harness tool results are first-class role=tool messages.
		// Responses represents their text as function_call_output items.
		if (message.role === "tool") {
			input.push(toolMessageOutput(message));
			continue;
		}
		appendMessageItems(input, message, reasoningFor, replay);
	}
	const instructions =
		system ?? (systemTexts.length > 0 ? systemTexts.join("\n\n") : undefined);
	return { ...(instructions === undefined ? {} : { instructions }), input };
}

/**
 * Map harness tool schemas to Responses function tools.
 *
 * OpenAI Responses may normalize schemas into strict mode when `strict` is
 * omitted. Codex and Copilot opt out to preserve harness optional parameters;
 * this does not prevent a model from voluntarily supplying optional fields.
 * Other providers keep their existing defaults unless explicitly opted out.
 *
 * @param tools - tool schemas from the request.
 * @param options - provider-specific opt-out from strict schema normalization.
 * @returns Responses `tools` array entries.
 */
export function toResponsesTools(
	tools: readonly ToolSchema[],
	options: { strict?: false } = {},
): Record<string, unknown>[] {
	return tools.map((tool) => ({
		type: "function",
		name: tool.name,
		description: tool.description,
		parameters: tool.parameters,
		...(options.strict === undefined ? {} : { strict: options.strict }),
	}));
}

/**
 * Convert harness messages and tool schemas into the OpenAI chat completions
 * request wire format.
 */

import type { ToolSchema } from "@deepseek-ai/dsh-llm";
import { LlmError } from "@deepseek-ai/dsh-llm";
import type {
	ResolvedToolResultBlock,
	TranslatableMessage,
} from "./resolved.js";
import { withToolResultImages } from "./resolved.js";

/** Flatten a tool result's content to plain text for a `tool` message. */
function toolResultText(block: ResolvedToolResultBlock): string {
	return block.content
		.map((part) => (part.type === "text" ? part.text : ""))
		.join("");
}

type ChatMessage = Record<string, unknown>;

/**
 * Turn a tool-role message into one `tool` wire message.
 *
 * @param message - the tool-role message.
 * @returns the wire message.
 */
function toolRoleMessage(message: TranslatableMessage): ChatMessage {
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
		role: "tool",
		tool_call_id: callId,
		content: message.content
			.map((block) => (block.type === "text" ? block.text : ""))
			.join(""),
	};
}

/**
 * Turn a developer-role message into a `developer` wire message.
 *
 * @param message - the developer-role message.
 * @returns the wire message, or undefined when it carries no text.
 */
function developerRoleMessage(
	message: TranslatableMessage,
): ChatMessage | undefined {
	const content = message.content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("");
	return content.length > 0 ? { role: "developer", content } : undefined;
}

/**
 * Turn a user-role message into wire messages. Tool results ride inside
 * user-role messages; they become their own `tool` messages while ordinary
 * blocks accumulate into one user entry.
 *
 * @param message - the user-role message.
 * @returns the wire messages in order.
 */
function userRoleMessages(message: TranslatableMessage): ChatMessage[] {
	const out: ChatMessage[] = [];
	let texts: string[] = [];
	let parts: ChatMessage[] = [];
	const flushUser = (): void => {
		if (parts.length > 0) {
			if (texts.length > 0) {
				parts.unshift({ type: "text", text: texts.join("\n") });
			}
			out.push({ role: "user", content: parts });
		} else if (texts.length > 0) {
			out.push({ role: "user", content: texts.join("\n") });
		}
		texts = [];
		parts = [];
	};
	for (const block of message.content) {
		switch (block.type) {
			case "text":
				if (parts.length > 0) {
					parts.push({ type: "text", text: block.text });
				} else {
					texts.push(block.text);
				}
				break;
			case "image":
				if ("dataBase64" in block) {
					parts.push({
						type: "image_url",
						image_url: {
							url: `data:${block.mediaType};base64,${block.dataBase64}`,
						},
					});
				}
				break;
			case "tool-result":
				flushUser();
				out.push({
					role: "tool",
					tool_call_id: String(block.toolCallId),
					content: toolResultText(block),
				});
				break;
			default:
				break;
		}
	}
	flushUser();
	return out;
}

/**
 * Turn an assistant message into a wire message: text becomes content, tool
 * calls become the tool_calls array.
 *
 * @param message - the assistant message.
 * @returns the wire message, or undefined when it carries neither.
 */
function assistantRoleMessage(
	message: TranslatableMessage,
): ChatMessage | undefined {
	const texts: string[] = [];
	const toolCalls: ChatMessage[] = [];
	for (const block of message.content) {
		switch (block.type) {
			case "text":
				texts.push(block.text);
				break;
			case "tool-call":
				toolCalls.push({
					id: String(block.id),
					type: "function",
					function: { name: block.name, arguments: block.arguments },
				});
				break;
			default:
				// reasoning (not replayed), unknown blocks.
				break;
		}
	}
	if (texts.length === 0 && toolCalls.length === 0) {
		return undefined;
	}
	return {
		role: "assistant",
		content: texts.join("\n"),
		...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
	};
}

/**
 * Collect the text blocks of a system-role message.
 *
 * @param message - the system-role message.
 * @returns its text blocks in order.
 */
function systemMessageTexts(message: TranslatableMessage): string[] {
	const texts: string[] = [];
	for (const block of message.content) {
		if (block.type === "text") {
			texts.push(block.text);
		}
	}
	return texts;
}

/**
 * Turn one non-system message into its wire messages.
 *
 * @param message - a tool, developer, user or assistant message.
 * @returns the wire messages in order (possibly none).
 */
function nonSystemMessages(message: TranslatableMessage): ChatMessage[] {
	if (message.role === "tool") {
		return [toolRoleMessage(message)];
	}
	if (message.role === "user") {
		return userRoleMessages(message);
	}
	const single =
		message.role === "developer"
			? developerRoleMessage(message)
			: assistantRoleMessage(message);
	return single === undefined ? [] : [single];
}

/**
 * Convert harness messages into chat completions `messages`. System-role
 * messages become one leading `system` message; an explicit `system` argument
 * wins over them when both exist. Reasoning blocks are not replayed (matching
 * the Responses translator). Images must arrive pre-resolved; an unresolved
 * ImageBlock is skipped because its bytes are unreachable here. A user message
 * carrying only text collapses to a plain string body (some endpoints still
 * reject content-part arrays); tool results become separate `tool` messages.
 *
 * @param messages - ordered conversation messages with resolved images.
 * @param system - explicit system prompt, which takes precedence.
 * @returns the wire `messages` array.
 */
export function toChatMessages(
	messages: readonly TranslatableMessage[],
	system?: string,
): Record<string, unknown>[] {
	const out: ChatMessage[] = [];
	const systemTexts: string[] = [];
	for (const message of withToolResultImages(messages)) {
		if (message.role === "system") {
			systemTexts.push(...systemMessageTexts(message));
		} else {
			out.push(...nonSystemMessages(message));
		}
	}
	const systemText =
		system ?? (systemTexts.length > 0 ? systemTexts.join("\n\n") : undefined);
	if (systemText !== undefined) {
		out.unshift({ role: "system", content: systemText });
	}
	return out;
}

/**
 * Minimal, non-mutating parameter schema hygiene for Chat Completions gateways:
 * strip top-level JSON Schema meta-keywords (`$schema`, `$id`) and default a
 * missing root `type` to `'object'` so strict backends (Gemini/Claude via
 * Copilot) do not reject valid tool definitions.
 */
function sanitizeChatToolParameters(
	parameters: Record<string, unknown>,
): Record<string, unknown> {
	const hasMeta = "$schema" in parameters || "$id" in parameters;
	const missingType = parameters.type === undefined;
	if (!hasMeta && !missingType) {
		return parameters;
	}
	const sanitized: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(parameters)) {
		if (key === "$schema" || key === "$id") {
			continue;
		}
		sanitized[key] = value;
	}
	if (sanitized.type === undefined) {
		sanitized.type = "object";
	}
	return sanitized;
}

/**
 * Map harness tool schemas to chat completions function tools.
 *
 * @param tools - tool schemas from the request.
 * @returns the wire `tools` array.
 */
export function toChatTools(
	tools: readonly ToolSchema[],
): Record<string, unknown>[] {
	return tools.map((tool) => ({
		type: "function",
		function: {
			name: tool.name,
			description: tool.description,
			parameters: sanitizeChatToolParameters(tool.parameters),
		},
	}));
}

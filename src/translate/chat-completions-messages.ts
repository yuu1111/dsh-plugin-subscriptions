/**
 * ハーネスのメッセージとツールスキーマを OpenAI Chat Completions リクエストの
 * ワイヤ形式に変換する
 */

import type { ToolSchema } from "@deepseek-ai/dsh-llm";
import { LlmError } from "@deepseek-ai/dsh-llm";
import type {
	ResolvedToolResultBlock,
	TranslatableMessage,
} from "./resolved.js";
import { withToolResultImages } from "./resolved.js";

/** `tool` メッセージ用に、ツール結果の内容をプレーンテキストにまとめる */
function toolResultText(block: ResolvedToolResultBlock): string {
	return block.content
		.map((part) => (part.type === "text" ? part.text : ""))
		.join("");
}

type ChatMessage = Record<string, unknown>;

/**
 * ツールロールのメッセージを1件の `tool` ワイヤメッセージに変換する
 *
 * @param message - ツールロールのメッセージ
 * @returns ワイヤメッセージ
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
 * 開発者ロールのメッセージを `developer` ワイヤメッセージに変換する
 *
 * @param message - 開発者ロールのメッセージ
 * @returns ワイヤメッセージ
 *   テキストがなければ undefined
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
 * ユーザーロールのメッセージをワイヤメッセージに変換する
 *
 * ユーザーロールのメッセージに
 * 含まれるツール結果はそれぞれ独立した `tool` メッセージにし、通常のブロックはユーザー
 * メッセージ1件にまとめる
 *
 * @param message - ユーザーロールのメッセージ
 * @returns 順序を保ったワイヤメッセージ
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
 * アシスタントメッセージをワイヤメッセージに変換する
 *
 * テキストは本文に、
 * ツール呼び出しは tool_calls 配列に入れる
 *
 * @param message - アシスタントメッセージ
 * @returns ワイヤメッセージ
 *   テキストもツール呼び出しもなければ undefined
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
 * システムロールのメッセージからテキストブロックを集める
 *
 * @param message - システムロールのメッセージ
 * @returns 元の順序に並んだテキストブロック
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
 * システムロール以外のメッセージ1件をワイヤメッセージに変換する
 *
 * @param message - ツール、開発者、ユーザー、またはアシスタントのメッセージ
 * @returns 順序を保ったワイヤメッセージ
 *   0件の場合もある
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
 * ハーネスのメッセージを Chat Completions の `messages` に変換する
 *
 * システムロールの
 * メッセージは先頭の `system` メッセージ1件にまとめる
 *
 * 明示的な `system` 引数もある場合は
 * そちらを優先する
 *
 * 推論ブロックは Responses の変換と同様に再送しない
 *
 * 画像は事前に解決
 * しておく必要があり、未解決の ImageBlock はここで画像のバイト列を取得できないため
 * スキップする
 *
 * 一部のエンドポイントではコンテンツパーツの配列がまだ拒否されるため、
 * テキストだけのユーザーメッセージの本文は単一の文字列にまとめる
 *
 * ツール結果は独立した
 * `tool` メッセージに変換する
 *
 * @param messages - 会話順に並んだメッセージ
 *   画像は解決済み
 * @param system - 優先して使う明示的なシステムプロンプト
 * @returns ワイヤ形式の `messages` 配列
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
 * 入力を変更せず、Chat Completions ゲートウェイ向けにパラメータースキーマを最小限
 * 整える
 *
 * トップレベルの JSON Schema メタキーワード（`$schema`、`$id`）を除き、
 * ルートに `type` がなければ `'object'` を補う
 *
 * これにより、厳格なバックエンド
 * （Copilot 経由の Gemini や Claude）でも有効なツール定義が拒否されない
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
 * ハーネスのツールスキーマを Chat Completions の関数ツールに変換する
 *
 * @param tools - リクエストのツールスキーマ
 * @returns ワイヤ形式の `tools` 配列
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

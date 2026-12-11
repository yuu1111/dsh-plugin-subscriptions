import type { ToolSchema } from "@deepseek-ai/dsh-llm";
import { LlmError } from "@deepseek-ai/dsh-llm";
import type {
	ResolvedToolResultBlock,
	TranslatableMessage,
} from "./resolved.js";
import { withToolResultImages } from "./resolved.js";

/**
 * 1件の Responses リクエスト向けに組み立てた `instructions` と `input` の組
 */
export interface ResponsesRequestInput {
	instructions?: string;
	input: Record<string, unknown>[];
}

/**
 * レスポンスから取り出した完了済みの推論出力アイテム1件
 *
 * 同じ会話の後続リクエストで
 * 完全なアイテムとして再送する
 *
 * Responses の入力スキーマでは推論アイテムの `id` と
 * `summary` は省略できず、`{ type, encrypted_content }` だけでは有効な入力にならない
 * そのため、ゲートウェイのアイテム ID（done イベントで届いた値）、要約の各要素、
 * ステータス、暗号化ペイロードを記録する
 *
 * ここで必須なのは `encrypted_content` だけで、
 * これを持たないアイテムは記録しない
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

/** `function_call_output` 用に、ツール結果の内容をプレーンテキストにまとめる */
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
 * ハーネスのメッセージを Responses の `instructions` と `input` アイテムに変換する
 * システムロールのメッセージは `instructions` になる
 *
 * 明示的な `system` 引数もある場合は
 * そちらを優先する
 *
 * 推論ブロックはテキストのまま再送しない
 *
 * ツール呼び出しの後も処理を
 * 続ける Responses モデルには、プロバイダーの完了済み推論アイテム（ID、要約、暗号化済み
 * ペイロード）を返す必要がある
 *
 * そのため `reasoningFor` で呼び出しごとに記録したアイテムを
 * 取得し、対応する function_call アイテムの前に再送できる
 *
 * 画像はあらかじめ解決済みで
 * なければならない（{@link TranslatableMessage}）
 *
 * 未解決の ImageBlock はここで画像の
 * バイト列を取得できないため、スキップする
 *
 * @param messages - 会話順に並んだメッセージ
 *   画像は解決済み
 * @param system - 優先して使う明示的なシステムプロンプト
 * @param reasoningFor - アダプターが保持していれば、ツール呼び出し ID に対応する完了済みの
 *   推論アイテム（ID、要約、ステータス、暗号化ペイロード）を取得する
 *   取得したアイテムは
 *   対応する function_call アイテムの前に再送する
 * @returns リクエスト本文にマージできるフィールド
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
 * ハーネスのツールスキーマを Responses の関数ツールに変換する
 *
 * OpenAI Responses は `strict` を省略すると、スキーマを厳格モードに正規化することがある
 * Codex と Copilot では、ハーネスの任意パラメーターを維持するために正規化を無効にする
 * モデルが自発的に任意のフィールドを渡すことは妨げない
 *
 * ほかのプロバイダーでは、
 * 明示的に無効化しない限り従来の既定値を使う
 *
 * @param tools - リクエストのツールスキーマ
 * @param options - 厳格モードへのスキーマ正規化を無効にするプロバイダー別のオプション
 * @returns Responses の `tools` 配列の要素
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

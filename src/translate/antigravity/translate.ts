/**
 * DeepSeek Harness のメッセージやツールの形式を、Gemini 形式に沿った Antigravity の
 * v1internal リクエストエンベロープに変換する
 */

import { randomUUID } from "node:crypto";
import type {
	ContentBlock,
	GenerateOptions,
	ToolSchema,
} from "@deepseek-ai/dsh-llm";
import { LlmError } from "@deepseek-ai/dsh-llm";
import { ToolCallId } from "../../core/compat.js";
import { isRecord } from "../../core/is-record.js";
import type {
	ResolvedToolResultBlock,
	TranslatableBlock,
	TranslatableMessage,
} from "../resolved.js";
import { withToolResultImages } from "../resolved.js";
import { antigravityToolParameters } from "./schema.js";
import { antigravityThinking } from "./thinking.js";

/**
 * 情報を欠かさず Antigravity に再送できるよう、アシスタントのブロックとともに保持するメタデータ
 */
export interface AntigravityBlockReplay {
	thoughtSignature?: string;
}

/**
 * Antigravity のリプレイ用エンベロープのマーカー
 */
export interface AntigravityReplayResponse {
	kind: "antigravity";
	version: 1;
	wireModel?: string;
}

/**
 * v1internal で使う Gemini パーツの最小限の構造
 */
export interface AntigravityPart {
	text?: string;
	thought?: boolean;
	thoughtSignature?: string;
	inlineData?: { mimeType: string; data: string };
	functionCall?: { id?: string; name?: string; args?: unknown };
	functionResponse?: {
		id: string;
		name: string;
		response: Record<string, unknown>;
	};
}

/**
 * Antigravity のリクエストエンベロープ全体
 */
export interface AntigravityRequest {
	project: string;
	requestId: string;
	model: string;
	userAgent: "antigravity";
	requestType: "agent";
	request: {
		contents: { role: "user" | "model"; parts: AntigravityPart[] }[];
		sessionId: string;
		systemInstruction?: { parts: { text: string }[] };
		tools?: { functionDeclarations: Record<string, unknown>[] }[];
		toolConfig?: { functionCallingConfig: { mode: "VALIDATED" } };
		generationConfig?: Record<string, unknown>;
	};
}

/**
 * ハーネスのツール結果を、Antigravity の `FunctionResponse.response` フィールドに必要な
 * JSON オブジェクトに正規化する
 *
 * このフィールドは単一の protobuf `Struct` に対応する
 * 配列、文字列、数値、真偽値をそのまま渡すと、エンドポイントが次のエラーで拒否する
 * "Proto field is not repeating, cannot start list"
 *
 * JSON オブジェクトだけは変更せず、
 * その他の JSON 値は、JSON として扱えない値に既に使用している "output" エンベロープで
 * 包む
 *
 * ほかの Cloud Code Assist クライアントも、すべてのツール結果をこの形式で送る
 */
function toolResultValue(
	block: ResolvedToolResultBlock,
): Record<string, unknown> {
	const text = block.content
		.map((part) => (part.type === "text" ? part.text : ""))
		.join("");
	let parsed: unknown;
	try {
		parsed = JSON.parse(text) as unknown;
	} catch {
		return {
			output: text,
			...(block.isError === true ? { isError: true } : {}),
		};
	}
	if (isRecord(parsed)) {
		return { ...parsed, ...(block.isError === true ? { isError: true } : {}) };
	}
	return {
		output: parsed,
		...(block.isError === true ? { isError: true } : {}),
	};
}

/** このアダプターが出力したブロック単位のリプレイ用メタデータを安全に読み取る */
function replayBlocks(
	message: TranslatableMessage,
	model?: string,
	wireModel = model,
): readonly AntigravityBlockReplay[] {
	const source = (
		message as TranslatableMessage & {
			source?: { kind?: string; replayState?: unknown };
		}
	).source;
	if (
		model !== undefined &&
		(message.source?.kind !== "model" ||
			message.source.provider !== "antigravity" ||
			message.source.model !== model)
	) {
		return [];
	}
	if (
		source?.kind !== "model" ||
		typeof source.replayState !== "object" ||
		source.replayState === null
	) {
		return [];
	}
	const envelope = source.replayState as {
		response?: unknown;
		blocks?: unknown;
	};
	const response = envelope.response as
		| Partial<AntigravityReplayResponse>
		| undefined;
	if (
		response === null ||
		response?.kind !== "antigravity" ||
		response.version !== 1 ||
		!Array.isArray(envelope.blocks)
	) {
		return [];
	}
	if (
		wireModel !== undefined &&
		(response.wireModel ??
			(message.source?.kind === "model" ? message.source.model : undefined)) !==
			wireModel
	) {
		return [];
	}
	return envelope.blocks.map((entry): AntigravityBlockReplay => {
		if (typeof entry !== "object" || entry === null) {
			return {};
		}
		const signature =
			"thoughtSignature" in entry ? entry.thoughtSignature : undefined;
		return typeof signature === "string" && signature.length > 0
			? { thoughtSignature: signature }
			: {};
	});
}

/**
 * ハーネスのツールスキーマを Gemini の関数宣言に変換する
 *
 * @param tools - ハーネスのツールスキーマ
 * @param model - 対象モデル
 * @returns Gemini の関数宣言
 */
export function toAntigravityTools(
	tools: readonly ToolSchema[],
	model = "gemini",
): { functionDeclarations: Record<string, unknown>[] }[] {
	if (tools.length === 0) {
		return [];
	}
	const legacy = /^(claude-|gpt-oss-)/.test(model);
	return [
		{
			functionDeclarations: tools.map((tool) => ({
				name: tool.name,
				description: tool.description,
				[legacy ? "parameters" : "parametersJsonSchema"]:
					antigravityToolParameters(tool.parameters, legacy),
			})),
		},
	];
}

const SKIP_THOUGHT_SIGNATURE_VALIDATOR = "skip_thought_signature_validator";

/**
 * 再送された関数呼び出しの思考署名を、このモデルが検証するかどうか
 *
 * Gemini 3 と 4 では、各ステップの最初の関数呼び出しに署名が必要
 *
 * 別のモデルやルートの履歴で
 * 再利用できる署名がなければ、ドキュメントに記載のプレースホルダーを使う
 * https://ai.google.dev/gemini-api/docs/generate-content/thought-signatures
 * この処理の対象はこれらのモデルファミリーに限定する
 *
 * 将来のバージョンやバージョンなしの
 * エイリアスで同じ代替処理を有効にする前には、検証が必要
 */
function requiresThoughtSignatures(model?: string): boolean {
	return model !== undefined && /^gemini-[34](?:[.-]|$)/i.test(model.trim());
}

type GeminiContent = { role: "user" | "model"; parts: AntigravityPart[] };

/**
 * 直前と同じ役割ならパーツを連結し、違えば新しい content として追加する
 *
 * @param out - 組み立て中の contents
 * @param role - 追加する content の役割
 * @param parts - 追加するパーツ
 */
function appendContent(
	out: GeminiContent[],
	role: GeminiContent["role"],
	parts: AntigravityPart[],
): void {
	const previous = out.at(-1);
	if (previous?.role === role) {
		previous.parts.push(...parts);
	} else {
		out.push({ role, parts });
	}
}

/**
 * ツール結果メッセージを functionResponse のパーツへ変換する
 *
 * @param message - ツール結果のメッセージ
 * @param callNames - ツール呼び出し ID から名前への対応
 * @returns functionResponse のパーツ
 */
function toolMessagePart(
	message: TranslatableMessage,
	callNames: ReadonlyMap<string, string>,
): AntigravityPart {
	const id =
		message.toolCallId ??
		message.tool_call_id ??
		(message.source?.kind === "tool"
			? String(message.source.callId)
			: undefined);
	if (id === undefined) {
		throw new LlmError("tool result has no call id", "INVALID_REQUEST");
	}
	return {
		functionResponse: {
			id,
			name: callNames.get(id) ?? "",
			response: toolResultValue({
				type: "tool-result",
				toolCallId: ToolCallId(id),
				content: message.content,
				...(message.isError === true ? { isError: true } : {}),
			}),
		},
	};
}

/** メッセージの各ブロックを変換する間に共有する、メッセージ単位の状態 */
interface BlockContext {
	callNames: Map<string, string>;
	model: string | undefined;
	sawFunctionCall: boolean;
}

/**
 * tool-call ブロックを functionCall のパーツへ変換する
 *
 * @param block - tool-call ブロック
 * @param signature - 再生用に保持していた thought signature
 * @param context - メッセージ内で共有する状態
 * @returns functionCall のパーツ
 */
function toolCallPart(
	block: Extract<TranslatableBlock, { type: "tool-call" }>,
	signature: string | undefined,
	context: BlockContext,
): AntigravityPart {
	context.callNames.set(String(block.id), block.name);
	let args: unknown;
	try {
		args = JSON.parse(block.arguments) as unknown;
	} catch {
		args = {};
	}
	const thoughtSignature =
		signature ??
		(!context.sawFunctionCall && requiresThoughtSignatures(context.model)
			? SKIP_THOUGHT_SIGNATURE_VALIDATOR
			: undefined);
	context.sawFunctionCall = true;
	return {
		functionCall: { id: String(block.id), name: block.name, args },
		...(thoughtSignature === undefined ? {} : { thoughtSignature }),
	};
}

/**
 * ブロック 1 つを Gemini のパーツへ変換する
 *
 * @param block - 変換するブロック
 * @param signature - 再生用に保持していた thought signature
 * @param context - メッセージ内で共有する状態
 * @returns パーツ(再生しないブロックなら undefined)
 */
function blockToPart(
	block: TranslatableBlock,
	signature: string | undefined,
	context: BlockContext,
): AntigravityPart | undefined {
	const withSignature =
		signature === undefined ? {} : { thoughtSignature: signature };
	switch (block.type) {
		case "text":
			// Antigravity's Claude-backed models reject empty text parts.
			return {
				text: block.text.trim().length > 0 ? block.text : ".",
				...withSignature,
			};
		case "reasoning":
			return signature === undefined
				? undefined
				: { thought: true, text: block.text, thoughtSignature: signature };
		case "image":
			return "dataBase64" in block
				? {
						inlineData: { mimeType: block.mediaType, data: block.dataBase64 },
						...withSignature,
					}
				: undefined;
		case "tool-call":
			return toolCallPart(block, signature, context);
		case "tool-result": {
			const id = String(block.toolCallId);
			return {
				functionResponse: {
					id,
					name: context.callNames.get(id) ?? "",
					response: toolResultValue(block),
				},
			};
		}
		default:
			// Reasoning is not replayed without its provider signature. The
			// signature-bearing metadata remains attached to tool-call blocks.
			return undefined;
	}
}

/**
 * ユーザーまたはモデルのメッセージをパーツ列へ変換する
 *
 * @param message - 変換するメッセージ
 * @param callNames - ツール呼び出し ID から名前への対応
 * @param model - ハーネス側のモデル ID
 * @param wireModel - 送信先のモデル ID
 * @returns パーツ列
 */
function messageParts(
	message: TranslatableMessage,
	callNames: Map<string, string>,
	model: string | undefined,
	wireModel: string | undefined,
): AntigravityPart[] {
	const metadata = replayBlocks(message, model, wireModel);
	const context: BlockContext = { callNames, model, sawFunctionCall: false };
	const parts: AntigravityPart[] = [];
	for (const [index, block] of message.content.entries()) {
		const part = blockToPart(block, metadata[index]?.thoughtSignature, context);
		if (part !== undefined) {
			parts.push(part);
		}
	}
	return parts;
}

/**
 * 画像を解決済みのハーネスメッセージを Gemini の contents に変換する
 *
 * DSH はツール結果を
 * ID で対応付けるが、Gemini のワイヤ形式では ID と名前の両方が必要なため、先行する
 * ツール呼び出しから関数レスポンスの名前を求める
 *
 * @param messages - 解決済みメッセージ
 * @param model - ハーネス側のモデル ID
 * @param wireModel - 送信先のモデル ID
 * @returns Gemini の contents
 */
export function toAntigravityContents(
	messages: readonly TranslatableMessage[],
	model?: string,
	wireModel = model,
): GeminiContent[] {
	const out: GeminiContent[] = [];
	const callNames = new Map<string, string>();
	for (const message of withToolResultImages(messages)) {
		if (message.role === "system") {
			continue;
		}
		if (message.role === "tool") {
			appendContent(out, "user", [toolMessagePart(message, callNames)]);
			continue;
		}
		const parts = messageParts(message, callNames, model, wireModel);
		if (parts.length > 0) {
			appendContent(
				out,
				message.role === "assistant" ? "model" : "user",
				parts,
			);
		}
	}
	return out;
}

/**
 * プロファイルがあればそれを優先し、無ければ推論強度から思考設定を導く
 *
 * @param options - 生成オプション
 * @param wireModel - 送信先のモデル ID
 * @param profile - リクエストのプロファイル
 * @returns 思考設定(不要なら undefined)
 */
function resolveThinkingConfig(
	options: GenerateOptions,
	wireModel: string,
	profile:
		| { thinkingLevel?: "LOW" | "MEDIUM" | "HIGH"; thinkingBudget?: number }
		| undefined,
): Record<string, unknown> | undefined {
	if (
		profile?.thinkingLevel === undefined &&
		profile?.thinkingBudget === undefined
	) {
		return antigravityThinking(
			options.model,
			options.reasoningEffort,
			options.maxTokens,
		);
	}
	if (
		profile.thinkingBudget !== undefined &&
		profile.thinkingBudget > 0 &&
		options.maxTokens !== undefined &&
		options.maxTokens <= profile.thinkingBudget
	) {
		throw new LlmError(
			`Antigravity maxTokens must exceed the thinking budget (${profile.thinkingBudget}) for ${wireModel}`,
			"INVALID_REQUEST",
		);
	}
	return {
		includeThoughts: true,
		...(profile.thinkingLevel === undefined
			? {}
			: { thinkingLevel: profile.thinkingLevel }),
		...(profile.thinkingBudget === undefined
			? {}
			: { thinkingBudget: profile.thinkingBudget }),
	};
}

/**
 * 出力トークン上限を返す(ストリーミングの Claude は上限を丸める)
 *
 * @param options - 生成オプション
 * @param forStreaming - ストリーミング用なら true
 * @returns 出力トークン上限(未指定なら undefined)
 */
function maxOutputTokensFor(
	options: GenerateOptions,
	forStreaming: boolean,
): number | undefined {
	const requested = options.maxTokens;
	// Claude models on the streaming path reject maxOutputTokens >= 65535
	if (
		forStreaming &&
		requested !== undefined &&
		options.model.startsWith("claude-") &&
		requested >= 65535
	) {
		return 64000;
	}
	return requested;
}

/**
 * システム指示の本文を返す
 *
 * @param options - 生成オプション
 * @param messages - 解決済みメッセージ
 * @returns システム指示(無ければ undefined)
 */
function systemText(
	options: GenerateOptions,
	messages: readonly TranslatableMessage[],
): string | undefined {
	if (options.system !== undefined) {
		return options.system;
	}
	const texts = messages.flatMap((message) =>
		message.role === "system"
			? message.content
					.filter(
						(block): block is Extract<ContentBlock, { type: "text" }> =>
							block.type === "text",
					)
					.map((block) => block.text)
			: [],
	);
	return texts.length > 0 ? texts.join("\n\n") : undefined;
}

/**
 * v1internal の generateContent/streamGenerateContent リクエストを1件組み立てる
 * forStreaming が true でモデルが Claude の場合、INVALID_ARGUMENT エラーを避けるために
 * maxOutputTokens の上限を 64000 にする
 *
 * @param options - 生成オプション
 * @param messages - 解決済みメッセージ
 * @param projectId - プロジェクト ID
 * @param forStreaming - ストリーミング用なら true
 * @param wireModel - 送信先のモデル ID
 * @param profile - リクエストのプロファイル
 * @returns v1internal リクエスト
 */
export function toAntigravityRequest(
	options: GenerateOptions,
	messages: readonly TranslatableMessage[],
	projectId: string,
	forStreaming = false,
	wireModel = options.model,
	profile?: {
		thinkingLevel?: "LOW" | "MEDIUM" | "HIGH";
		thinkingBudget?: number;
	},
): AntigravityRequest {
	const tools = toAntigravityTools(options.tools ?? [], options.model);
	const thinkingConfig = resolveThinkingConfig(options, wireModel, profile);
	const maxOutputTokens = maxOutputTokensFor(options, forStreaming);
	const generationConfig: Record<string, unknown> = {
		...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
		...(options.temperature === undefined
			? {}
			: { temperature: options.temperature }),
		...(options.stop === undefined || options.stop.length === 0
			? {}
			: { stopSequences: options.stop }),
		...(thinkingConfig === undefined ? {} : { thinkingConfig }),
	};
	const system = systemText(options, messages);
	const sessionId =
		options.sessionId === undefined ? randomUUID() : String(options.sessionId);
	return {
		project: projectId,
		requestId: `agent/${String(Date.now())}/${randomUUID()}/4`,
		model: wireModel,
		userAgent: "antigravity",
		requestType: "agent",
		request: {
			contents: toAntigravityContents(messages, options.model, wireModel),
			sessionId,
			...(system === undefined || system.length === 0
				? {}
				: { systemInstruction: { parts: [{ text: system }] } }),
			...(tools.length === 0
				? {}
				: {
						tools,
						toolConfig: {
							functionCallingConfig: { mode: "VALIDATED" as const },
						},
					}),
			...(Object.keys(generationConfig).length === 0
				? {}
				: { generationConfig }),
		},
	};
}

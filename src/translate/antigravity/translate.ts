/**
 * DeepSeek Harness message/tool vocabulary to Antigravity's Gemini-shaped
 * v1internal request envelope, plus response/SSE translation back to the
 * harness streaming contract.
 */

import { randomUUID } from "node:crypto";
import type { AttachmentStore } from "@deepseek-ai/dsh-attachment";
import type {
	ContentBlock,
	GenerateOptions,
	StreamChunk,
	TokenUsage,
	ToolSchema,
} from "@deepseek-ai/dsh-llm";
import { EMPTY_RESPONSE_CODE, LlmError } from "@deepseek-ai/dsh-llm";
import { ToolCallId } from "../../core/compat.js";
import { isRecord } from "../../core/is-record.js";
import type {
	ResolvedToolResultBlock,
	TranslatableBlock,
	TranslatableMessage,
} from "../resolved.js";
import { withToolResultImages } from "../resolved.js";
import { parseSse } from "../sse.js";
import { AntigravityOutputImages } from "./images.js";
import { antigravityToolParameters } from "./schema.js";
import { antigravityThinking } from "./thinking.js";

/** Metadata retained with an assistant block for lossless Antigravity replay. */
interface AntigravityBlockReplay {
	thoughtSignature?: string;
}

/** Antigravity replay envelope marker. */
interface AntigravityReplayResponse {
	kind: "antigravity";
	version: 1;
	wireModel?: string;
}

/**
 * Minimal Gemini part shape used by v1internal.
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
 * A response part: `inlineData` is unvalidated wire data until the image saver checks it.
 */
export interface AntigravityResponsePart
	extends Omit<AntigravityPart, "inlineData"> {
	inlineData?: unknown;
}

/**
 * Full Antigravity request envelope.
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
 * Normalize a harness tool result to the JSON object Antigravity's
 * `FunctionResponse.response` field requires. That field maps to a singular
 * protobuf `Struct`, so a bare array, string, number or boolean is rejected
 * by the endpoint with "Proto field is not repeating, cannot start list".
 * Only a non-array JSON object survives verbatim; every other JSON value is
 * wrapped in the same "output" envelope the non-JSON path already uses --
 * the shape other Cloud Code Assist clients send for every tool result.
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

/** Safely read per-block replay metadata emitted by this adapter. */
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
 * Map harness tool schemas to Gemini function declarations.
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
 * Whether this model validates thought signatures on replayed function calls.
 *
 * Gemini 3 and 4 require a signature on the first function call of each step;
 * foreign history uses the documented placeholder when no signature can be reused.
 * https://ai.google.dev/gemini-api/docs/generate-content/thought-signatures
 * Keep this scoped to these model families; future versions and unversioned aliases
 * need verification before enabling the same fallback.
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

/** Per-message state shared while converting its blocks. */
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
 * Convert resolved harness messages into Gemini contents. Function response
 * names are recovered from prior tool calls because DSH correlates results by
 * id while the Gemini wire requires both id and name.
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
 * Build one v1internal generateContent/streamGenerateContent request.
 * When forStreaming is true and the model is Claude, caps maxOutputTokens at 64000
 * to avoid INVALID_ARGUMENT errors.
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

/**
 * Antigravity SSE/non-stream response subset.
 */
export interface AntigravityResponseEvent {
	response?: {
		candidates?: {
			content?: { parts?: AntigravityResponsePart[] };
			finishReason?: string;
		}[];
		usageMetadata?: {
			promptTokenCount?: number;
			candidatesTokenCount?: number;
			thoughtsTokenCount?: number;
			totalTokenCount?: number;
			cachedContentTokenCount?: number;
		};
	};
}

function hasOnly(
	record: Record<string, unknown>,
	keys: readonly string[],
	type: "string" | "number" | "boolean",
): boolean {
	return Object.entries(record).every(
		([key, value]) =>
			!keys.includes(key) || value === undefined || typeof value === type,
	);
}

function isResponsePart(value: unknown): value is AntigravityResponsePart {
	if (
		!isRecord(value) ||
		!hasOnly(value, ["text", "thoughtSignature"], "string") ||
		!hasOnly(value, ["thought"], "boolean")
	) {
		return false;
	}
	const { functionCall } = value;
	return (
		functionCall === undefined ||
		(isRecord(functionCall) && hasOnly(functionCall, ["id", "name"], "string"))
	);
}

function isCandidate(value: unknown): boolean {
	if (!isRecord(value) || !hasOnly(value, ["finishReason"], "string")) {
		return false;
	}
	const { content } = value;
	if (content === undefined) {
		return true;
	}
	if (!isRecord(content)) {
		return false;
	}
	return (
		content.parts === undefined ||
		(Array.isArray(content.parts) && content.parts.every(isResponsePart))
	);
}

/** Checks the fields the translator reads. `inlineData` stays unchecked: the image saver rejects a bad one with its own error code. */
function isAntigravityResponseEvent(
	value: unknown,
): value is AntigravityResponseEvent {
	if (!isRecord(value)) {
		return false;
	}
	const { response } = value;
	if (response === undefined) {
		return true;
	}
	if (!isRecord(response)) {
		return false;
	}
	const { candidates, usageMetadata } = response;
	return (
		(candidates === undefined ||
			(Array.isArray(candidates) && candidates.every(isCandidate))) &&
		(usageMetadata === undefined ||
			(isRecord(usageMetadata) &&
				hasOnly(
					usageMetadata,
					[
						"promptTokenCount",
						"candidatesTokenCount",
						"thoughtsTokenCount",
						"totalTokenCount",
						"cachedContentTokenCount",
					],
					"number",
				)))
	);
}

/**
 * Validate one decoded response frame.
 *
 * @param value - デコード済みのフレーム
 * @returns 検証済みのレスポンスイベント
 * @throws LlmError MALFORMED_RESPONSE when the frame does not have the shape the translator reads.
 */
export function parseAntigravityEvent(
	value: unknown,
): AntigravityResponseEvent {
	if (!isAntigravityResponseEvent(value)) {
		throw new LlmError(
			"malformed Antigravity response payload",
			"MALFORMED_RESPONSE",
		);
	}
	return value;
}

/**
 * Map Gemini usage metadata to the harness's disjoint counters.
 *
 * @param metadata - Gemini の usageMetadata
 * @returns ハーネスのトークン使用量
 */
export function mapAntigravityUsage(
	metadata: NonNullable<
		NonNullable<AntigravityResponseEvent["response"]>["usageMetadata"]
	>,
): TokenUsage {
	const cached = metadata.cachedContentTokenCount ?? 0;
	return {
		inputTokens: Math.max(0, (metadata.promptTokenCount ?? 0) - cached),
		outputTokens: metadata.candidatesTokenCount ?? 0,
		...(cached > 0 ? { cacheReadTokens: cached } : {}),
		...(metadata.thoughtsTokenCount === undefined
			? {}
			: { reasoningTokens: metadata.thoughtsTokenCount }),
	};
}

interface OpenBlock {
	index: number;
	kind: "text" | "reasoning" | "tool-call";
	text: string;
	id?: string;
	name?: string;
	thoughtSignature?: string;
}

/**
 * Push translator for both parsed SSE events and one non-stream response.
 */
export class AntigravityStreamTranslator {
	private blocks = new Map<string, OpenBlock>();
	private closed: AntigravityBlockReplay[] = [];
	private nextIndex = 0;
	private sawContent = false;
	private sawThoughtImage = false;
	private sawReasoning = false;
	private sawToolCall = false;
	terminated = false;
	private usage: TokenUsage | undefined;
	private readonly images: AntigravityOutputImages;

	constructor(attachments?: AttachmentStore, signal?: AbortSignal) {
		this.images = new AntigravityOutputImages(attachments, signal);
	}

	private open(
		key: string,
		kind: OpenBlock["kind"],
		chunks: StreamChunk[],
		values: Partial<OpenBlock> = {},
	): OpenBlock {
		const block: OpenBlock = {
			index: this.nextIndex++,
			kind,
			text: "",
			...values,
		};
		this.blocks.set(key, block);
		chunks.push({ type: "block-start", index: block.index, blockType: kind });
		return block;
	}

	private close(key: string, chunks: StreamChunk[]): void {
		const block = this.blocks.get(key);
		if (block === undefined) {
			return;
		}
		this.blocks.delete(key);
		let content: ContentBlock;
		if (block.kind === "text") {
			content = { type: "text", text: block.text };
		} else if (block.kind === "reasoning") {
			content = { type: "reasoning", text: block.text };
		} else {
			content = {
				type: "tool-call",
				id: ToolCallId(block.id ?? `call_${randomUUID().replaceAll("-", "")}`),
				name: block.name ?? "",
				arguments: block.text,
			};
		}
		this.closed[block.index] =
			block.thoughtSignature === undefined
				? {}
				: { thoughtSignature: block.thoughtSignature };
		chunks.push({ type: "block-end", index: block.index, block: content });
	}

	private closeAll(chunks: StreamChunk[]): void {
		for (const key of Array.from(this.blocks.keys())) {
			this.close(key, chunks);
		}
	}

	private finish(reason: string | undefined): StreamChunk {
		const replayState = {
			response: {
				kind: "antigravity",
				version: 1,
			} satisfies AntigravityReplayResponse,
			blocks: this.closed,
		};
		if (!this.sawContent && (!this.sawReasoning || this.sawThoughtImage)) {
			return {
				type: "finish",
				reason: {
					kind: "error",
					failure: {
						message: "Antigravity returned no content",
						code: EMPTY_RESPONSE_CODE,
					},
				},
			};
		}
		if (reason === "MAX_TOKENS") {
			return { type: "finish", reason: { kind: "max-tokens" }, replayState };
		}
		if (
			reason === "SAFETY" ||
			reason === "RECITATION" ||
			reason === "BLOCKLIST"
		) {
			return {
				type: "finish",
				reason: {
					kind: "error",
					failure: {
						message: `Antigravity blocked the response (${reason})`,
						code: "CONTENT_FILTER",
					},
				},
			};
		}
		return {
			type: "finish",
			reason: { kind: this.sawToolCall ? "tool-calls" : "stop" },
			replayState,
		};
	}

	// Process one decoded Antigravity response frame.
	async push(event: AntigravityResponseEvent): Promise<StreamChunk[]> {
		if (this.terminated) {
			return [];
		}
		const chunks: StreamChunk[] = [];
		const usage = event.response?.usageMetadata;
		if (usage !== undefined) {
			this.usage = mapAntigravityUsage(usage);
		}
		const candidate = event.response?.candidates?.[0];
		for (const [partIndex, part] of (
			candidate?.content?.parts ?? []
		).entries()) {
			await this.pushPart(part, partIndex, chunks);
		}
		if (candidate?.finishReason !== undefined) {
			this.closeAll(chunks);
			if (this.usage !== undefined) {
				chunks.push({ type: "usage", usage: this.usage });
			}
			chunks.push(this.finish(candidate.finishReason));
			this.terminated = true;
		}
		return chunks;
	}

	// Translate one response part into chunks, by the kind of content it carries.
	private async pushPart(
		part: AntigravityResponsePart,
		partIndex: number,
		chunks: StreamChunk[],
	): Promise<void> {
		const hasText = typeof part.text === "string" && part.text.length > 0;
		if (part.thought === true && part.inlineData !== undefined) {
			// Intermediate sketches are not answer attachments or replayable final images.
			// Keep the parts on either side separate so their signatures stay aligned.
			this.closeAll(chunks);
			this.sawThoughtImage = true;
		} else if (hasText) {
			this.pushText(part, part.thought === true, chunks);
		} else if (part.inlineData !== undefined) {
			await this.pushImage(part, part.inlineData, chunks);
		} else if (part.functionCall !== undefined) {
			this.pushFunctionCall(part, part.functionCall, partIndex, chunks);
		}
	}

	// Append a text or reasoning delta to its open block.
	private pushText(
		part: AntigravityResponsePart,
		reasoning: boolean,
		chunks: StreamChunk[],
	): void {
		const text = part.text ?? "";
		const key = reasoning ? "reasoning" : "text";
		const block = this.blocks.get(key) ?? this.open(key, key, chunks);
		block.text += text;
		if (part.thoughtSignature !== undefined) {
			block.thoughtSignature = part.thoughtSignature;
		}
		if (reasoning) {
			this.sawReasoning = true;
			chunks.push({ type: "reasoning-delta", index: block.index, text });
		} else {
			this.sawContent = true;
			chunks.push({ type: "text-delta", index: block.index, text });
		}
	}

	// Store an inline image and emit it as its own block.
	private async pushImage(
		part: AntigravityResponsePart,
		inlineData: unknown,
		chunks: StreamChunk[],
	): Promise<void> {
		// Finish preceding text so later text cannot coalesce across an image.
		// Do not publish a partial image before storage/admission succeeds.
		const block = await this.images.save(inlineData);
		this.closeAll(chunks);
		const index = this.nextIndex++;
		chunks.push({ type: "block-start", index, blockType: "image" });
		chunks.push({ type: "block-end", index, block });
		this.closed[index] =
			part.thoughtSignature === undefined
				? {}
				: { thoughtSignature: part.thoughtSignature };
		this.sawContent = true;
	}

	// Emit one complete function call as its own block.
	private pushFunctionCall(
		part: AntigravityResponsePart,
		call: NonNullable<AntigravityResponsePart["functionCall"]>,
		partIndex: number,
		chunks: StreamChunk[],
	): void {
		const id =
			typeof call.id === "string" && call.id.length > 0
				? call.id
				: `call_${randomUUID().replaceAll("-", "")}`;
		const key = `call:${id}:${String(partIndex)}`;
		const args = JSON.stringify(call.args ?? {});
		const block = this.open(key, "tool-call", chunks, {
			id,
			name: call.name ?? "",
			...(part.thoughtSignature === undefined
				? {}
				: { thoughtSignature: part.thoughtSignature }),
		});
		block.text = args;
		this.sawContent = true;
		this.sawToolCall = true;
		chunks.push({
			type: "tool-call-delta",
			index: block.index,
			id: ToolCallId(id),
			name: call.name ?? "",
			argumentsDelta: args,
		});
		this.close(key, chunks);
	}
}

/**
 * Consume Antigravity's SSE response into the DSH streaming contract.
 *
 * @param stream - SSE のバイト列ストリーム
 * @param onActivity - 受信のたびに呼ぶコールバック
 * @param attachments - 添付ストア
 * @param signal - 中断シグナル
 * @returns ストリームのチャンク
 */
export async function* streamAntigravity(
	stream: ReadableStream<Uint8Array>,
	onActivity?: () => void,
	attachments?: AttachmentStore,
	signal?: AbortSignal,
): AsyncGenerator<StreamChunk> {
	const translator = new AntigravityStreamTranslator(attachments, signal);
	for await (const event of parseSse(stream, onActivity)) {
		if (event.data === "[DONE]") {
			break;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(event.data);
		} catch (error) {
			throw new LlmError(
				"malformed Antigravity SSE payload",
				"MALFORMED_RESPONSE",
				{ cause: error },
			);
		}
		yield* await translator.push(parseAntigravityEvent(parsed));
		if (translator.terminated) {
			return;
		}
	}
	if (!translator.terminated) {
		throw new LlmError(
			"Antigravity SSE stream ended before a finish chunk",
			"STREAM_CLOSED",
		);
	}
}

/**
 * Translate a non-stream generateContent response using the same state machine.
 *
 * @param event - 非ストリームのレスポンス
 * @param attachments - 添付ストア
 * @param signal - 中断シグナル
 * @returns 変換したチャンク
 */
export async function parseAntigravityResponse(
	event: AntigravityResponseEvent,
	attachments?: AttachmentStore,
	signal?: AbortSignal,
): Promise<StreamChunk[]> {
	const translator = new AntigravityStreamTranslator(attachments, signal);
	const chunks = await translator.push(event);
	if (!translator.terminated) {
		throw new LlmError(
			"Antigravity response ended before a finish reason",
			"STREAM_CLOSED",
		);
	}
	return chunks;
}

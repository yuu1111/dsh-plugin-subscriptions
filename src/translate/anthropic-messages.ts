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
 * 送信するメッセージと、その応答に記録する必要がある関連付け情報
 */
export interface AnthropicMessagesAssembly {
	messages: AnthropicMessage[];
	binding: ThinkingBinding;
	// How many thinking / redacted_thinking blocks are replayed.
	replayedThinking: number;
}

/** ネイティブの画像ブロックを保持しつつ、テキストだけの場合は従来のワイヤ形式を保つ */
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
 * ユーザーメッセージの `tool_result` ブロックを切れ目のないひとまとまりにして
 * 先頭へ移す
 *
 * 結果ブロック同士とそれ以外のブロック同士の相対順序はそれぞれ保つ
 *
 * Anthropic はすべての `tool_use` に対する応答を、次のメッセージの*先頭*から探す
 * そのため、結果の前や間に別のブロックがあると、応答のない呼び出しがあると見なして
 * リクエストを拒否する
 *
 * ハーネスはユーザーの1ターン分の内容を1つのメッセージにまとめ、
 * 並列ツール呼び出しでは結果が呼び出しごとに別のメッセージとして届く
 *
 * このため、
 * 途中で追加された文脈は結果と結果の間に入る
 *
 * ここでまとめ直せば、到着順にかかわらず
 * 結果を先頭に置ける
 *
 * 結果*同士*の順序は問われない
 * @param message - 組み立て済みのユーザーメッセージ1件
 *   元のオブジェクト内で並べ替える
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

/** 組み立て中のワイヤメッセージ1件と、その中で始まったレスポンス */
interface WorkingMessage {
	role: "user" | "assistant";
	content: Record<string, unknown>[];
	responses: number[];
}

/**
 * 履歴内のコンテンツブロック1件をワイヤブロックに変換する
 *
 * @param message - ブロックを含むメッセージ
 * @param block - コンテンツブロック
 * @param position - メッセージ内でのブロックの位置
 * @param ctx - リクエストの履歴、ツール ID の対応表、プレースホルダーの一覧
 * @returns ワイヤブロック
 *   送信する内容がない場合は undefined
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
 * ツールロールのメッセージを `tool_result` ワイヤブロックに変換する
 *
 * @param message - ツールロールのメッセージ
 * @param toolId - 保存済みのツール呼び出し ID をワイヤ ID に変換する関数
 * @returns ワイヤブロック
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
 * ユーザーメッセージではツール結果を先頭に置く
 *
 * ほかのロールは変更しない
 *
 * @param message - 組み立て済みのメッセージ1件
 *   元のオブジェクト内で並べ替える
 * @returns 同じメッセージ
 */
function withLeadingToolResults(message: AnthropicMessage): AnthropicMessage {
	if (message.role === "user") {
		leadWithToolResults(message);
	}
	return message;
}

/**
 * ロールが同じなら最後のワイヤメッセージにブロックを追加し、異なるなら新しいメッセージを作る
 *
 * @param out - ここまでのワイヤメッセージ
 *   元の配列に追加する
 * @param role - ブロックのロール
 * @param blocks - 追加するワイヤブロック
 * @returns 新しいメッセージを作った場合は true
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
 * 履歴をワイヤメッセージに変換し、同じロールが連続する場合は結合する
 *
 * @param messages - 会話順に並んだメッセージ
 * @param history - 履歴のリプレイ用メタデータ
 *   各レスポンスの記録にワイヤメッセージのインデックスを設定する
 * @param toolId - 保存済みのツール呼び出し ID をワイヤ ID に変換する関数
 * @param placeholders - 再送可能な各推論ブロックのプレースホルダーを受け取る
 * @returns ワイヤメッセージ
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
 * 各レスポンスの開始位置でプレフィックスダイジェストを計算し、リクエスト全体のハッシュを返す
 *
 * @param working - ここまでに組み立てたワイヤメッセージ
 * @param history - リプレイ用メタデータ
 *   各レスポンスの `prefixHere` を書き換える
 * @param placeholders - プレフィックスに含めないプレースホルダーブロック
 * @param base - リクエスト単位のプレフィックス
 * @returns 全メッセージを含むハッシュ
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
 * 採用しなかった推論を取り除き、空になったメッセージを省き、新たに隣り合った同じロールのメッセージを結合する
 *
 * @param working - ここまでに組み立てたワイヤメッセージ
 * @param placeholders - プレースホルダーブロックと対応する候補のインデックス
 * @param chosen - 送信する候補のインデックス
 * @returns 整理後のメッセージと、省略したメッセージがあるかどうか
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
 * 各プレースホルダーを対応する署名付き推論ブロックに置き換え、採用されていなければ取り除く
 *
 * @param working - 確定済みのワイヤメッセージ
 * @param placeholders - プレースホルダーブロックと対応する候補のインデックス
 * @param chosen - 送信する候補のインデックス
 * @param history - 候補を保持するリプレイ用メタデータ
 * @returns 最終的なメッセージ、再送した推論ブロック、および最後に再送したブロックのダイジェスト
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
 * ハーネスのメッセージを Anthropic のメッセージに変換する
 *
 * 同じロールが連続する場合は
 * 複数のコンテンツブロックを持つ1つのメッセージにまとめる
 *
 * ツール結果は `tool_result`
 * ブロックを持つユーザーメッセージになり、結合後も結果を先頭にまとめて配置する
 * （{@link leadWithToolResults}）
 *
 * 会話開始前のシステムロールのメッセージは
 * {@link toAnthropicSystem} が処理するため、ここではスキップする
 *
 * 開始後のものは
 * ユーザーロールの `<system-reminder>` ブロックとして元の位置に残す
 * 画像はあらかじめ解決済みでなければならない（{@link TranslatableMessage}）
 * 未解決の ImageBlock はここで画像のバイト列を取得できないため、スキップする
 *
 * 推論ブロックは、今回のリクエストと同じルートおよびモデルのレスポンスで、かつ
 * 関連付けがまだ有効な場合に限り、署名付きの `thinking` / `redacted_thinking`
 * ブロックとして元の位置に再送する（{@link selectThinking}）
 *
 * 元のブロックの直前に
 * あったプレフィックスを、組み立て中のリクエストに基づいて計算するため、システム
 * プロンプトやツール集合、それ以前のメッセージが変わると、関連付けられた推論は
 * 省略する
 *
 * 残りの履歴は従来どおり送信する
 *
 * OpenAI Codex ルートの `call_…|fc_…` など、Messages API が拒否するツール呼び出し ID は、
 * 毎回同じ有効な形式に変換して送る（{@link anthropicToolIds}）
 *
 * 受理される ID や保存済みの
 * 履歴は変更しない
 *
 * @param messages - 会話順に並んだメッセージ
 *   画像は解決済み
 * @param replay - リクエストのルート、モデル、リクエスト単位のプレフィックス
 * 省略すると推論を再送しない
 * @returns メッセージと、その応答に記録する必要がある関連付け情報
 */
export function assembleAnthropicMessages(
	messages: readonly TranslatableMessage[],
	replay?: ThinkingReplayContext,
): AnthropicMessagesAssembly {
	const history = replayHistory(messages, replay);
	const toolId = anthropicToolIds(messages);
	/** 採用する候補を選ぶ前に最終位置が分かるよう、各候補に用意するプレースホルダーオブジェクト */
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
 * ハーネスのメッセージを Anthropic のメッセージに変換する（{@link assembleAnthropicMessages}）
 *
 * @param messages - 会話順に並んだメッセージ
 *   画像は解決済み
 * @param replay - リクエストのルート、モデル、リクエスト単位のプレフィックス
 *   省略すると推論を再送しない
 * @returns 会話順に並んだ Anthropic メッセージ
 */
export function toAnthropicMessages(
	messages: readonly TranslatableMessage[],
	replay?: ThinkingReplayContext,
): AnthropicMessage[] {
	return assembleAnthropicMessages(messages, replay).messages;
}

/**
 * 会話にキャッシュのブレークポイントを直接付ける
 *
 * 最後のコンテンツブロックから
 * {@link CACHE_BLOCK_STRIDE} ブロックずつさかのぼり、合計 {@link
 * MESSAGE_CACHE_BREAKPOINTS} 個付ける
 *
 * 履歴は末尾に追加するだけなので、あるリクエストで最後にマークしたブロックは次の
 * リクエストでもバイト単位で一致し、そのエントリを次のリクエストで読み取る
 * Anthropic の探索範囲と同じ数え方になるよう、マーカーの間隔はメッセージごとではなく
 * 全体を平坦化したブロック列で数える
 *
 * Anthropic は `thinking` または `redacted_thinking` ブロックの `cache_control` を
 * 拒否する（HTTP 400）
 *
 * そこにマーカーを付けるはずだった場合は、マーカーを付けられる
 * 直近の先行ブロックに移す
 *
 * 次のマーカーの探索範囲にはどちらの場合でも推論ブロックが
 * 含まれるため、キャッシュされるプレフィックスには引き続きそのブロックが含まれる
 *
 * @param messages - 組み立て済みの Anthropic メッセージ
 *   元のオブジェクトにマーカーを付ける
 * @param ttl - 全マーカーで使うキャッシュの有効期間
 *   既定値は5分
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

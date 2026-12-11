import { createHash, type Hash } from "node:crypto";
import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import { isRecord } from "../core/is-record.js";
import { parseToolInput } from "./anthropic-tool-ids.js";
import type { TranslatableBlock } from "./resolved.js";

/**
 * 推論内容を読み取れない `redacted_thinking` ブロックを表すハーネスのテキスト
 */
export const REDACTED_THINKING_TEXT = "[Reasoning redacted]";

/**
 * 1つの推論ブロックの署名または非公開のペイロードを識別する、短く安定した値
 *
 * @param opaque - thinking ブロックの署名または redacted のペイロード
 * @returns 署名またはペイロードを識別するダイジェスト文字列
 */
export function replayDigest(opaque: string): string {
	return createHash("sha256")
		.update(opaque, "utf8")
		.digest("base64url")
		.slice(0, 22);
}

/** 同じ内容から常に同じハッシュ値が得られるよう、オブジェクトのキーを並べ替えた JSON */
function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) {
		return `[${value.map(canonicalJson).join(",")}]`;
	}
	if (isRecord(value)) {
		return `{${Object.keys(value)
			.sort()
			.filter((key) => value[key] !== undefined)
			.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
			.join(",")}}`;
	}
	return JSON.stringify(value);
}

/**
 * プレフィックス検証で参照する形式のワイヤブロック
 *
 * キャッシュマーカーはプレフィックスに含めない
 */
function prefixView(block: Record<string, unknown>): Record<string, unknown> {
	if (!("cache_control" in block)) {
		return block;
	}
	const { cache_control: _marker, ...rest } = block;
	return rest;
}

/**
 * ワイヤブロックが thinking ブロックかどうかを判定する
 *
 * @param block - 判定対象のワイヤブロック
 * @returns thinking または redacted_thinking なら true
 */
export function isThinkingBlock(block: Record<string, unknown>): boolean {
	return block.type === "thinking" || block.type === "redacted_thinking";
}

/**
 * 各推論ブロックのプレフィックスのうち、リクエスト単位の部分のダイジェスト
 * `system` ブロックと、集合として比較する `tools`（検証では順序を問わない）が対象で、
 * キャッシュマーカーは含めない
 *
 * @param system - リクエストの `system` ブロック
 * @param tools - リクエストで送信する `tools` があればその値
 * @returns メッセージ単位の各プレフィックスダイジェストの基になるダイジェスト
 */
export function requestBaseDigest(
	system: readonly Record<string, unknown>[],
	tools: readonly Record<string, unknown>[] = [],
): string {
	const set = tools.map((tool) => canonicalJson(prefixView(tool))).sort();
	return createHash("sha256")
		.update(canonicalJson(system.map(prefixView)))
		.update(`\u0000${set.join("\u0000")}`)
		.digest("base64url");
}

/**
 * リクエスト基底ダイジェストから始まる、積み上げ式のプレフィックスハッシュを作る
 *
 * @param base - リクエスト基底ダイジェスト
 * @returns 基底を取り込んだ直後のハッシュ
 */
export function prefixHash(base: string): Hash {
	return createHash("sha256").update(base);
}

/**
 * ブロック 1 つをロール付きでプレフィックスハッシュへ取り込む
 * cache_control は取り込まない
 *
 * @param hash - 更新対象のプレフィックスハッシュ
 * @param role - ブロックのロール
 * @param block - 取り込むワイヤブロック
 */
export function hashBlock(
	hash: Hash,
	role: string,
	block: Record<string, unknown>,
): void {
	hash.update(`\u0001${role}\u0000${canonicalJson(prefixView(block))}`);
}

/**
 * プレフィックスハッシュの現在値をダイジェスト文字列にする
 * ハッシュ自体は更新されない
 *
 * @param hash - 対象のプレフィックスハッシュ
 * @returns 32 文字のダイジェスト文字列
 */
export function prefixDigest(hash: Hash): string {
	return hash.copy().digest("base64url").slice(0, 32);
}

/**
 * アシスタントの tool-call ブロックを tool_use ワイヤブロックへ変換する
 *
 * @param block - 変換対象の tool-call ブロック
 * @param toolId - 保存済みの tool-call ID をワイヤ ID へ写す関数
 * @returns tool_use ワイヤブロック
 */
export function toolUseWireBlock(
	block: Extract<TranslatableBlock | ContentBlock, { type: "tool-call" }>,
	toolId: (id: string) => string,
): Record<string, unknown> {
	return {
		type: "tool_use",
		id: toolId(String(block.id)),
		name: block.name,
		input: parseToolInput(block.arguments),
	};
}

/**
 * アシスタントメッセージの非推論ブロックを送信するときのワイヤブロック
 * その位置で Messages API が受け付けないブロックなら undefined
 * @param toolId - 送信するツール呼び出し ID
 *   リクエストでは {@link anthropicToolIds} を使い、
 * レスポンス内容のダイジェストを求めるときは保存済みの ID を使う
 */
function assistantWireBlock(
	block: TranslatableBlock | ContentBlock,
	toolId: (id: string) => string,
): Record<string, unknown> | undefined {
	switch (block.type) {
		case "text":
			return { type: "text", text: block.text };
		case "tool-call":
			return toolUseWireBlock(block, toolId);
		case "image":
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
			return undefined;
	}
}

/**
 * 1件のアシスタント応答に含まれる、推論以外の内容をワイヤ形式で表したダイジェスト
 * 同じレスポンスのテキストやツール呼び出しの後に続く推論ブロックは、その内容にも
 * 関連付けられる
 *
 * したがって、再送には保存されたレスポンスが変わっていないことも必要
 *
 * @param blocks - 1 つのアシスタント応答のコンテンツブロック
 * @returns 非 thinking コンテンツのダイジェスト文字列
 */
export function responseContentDigest(
	blocks: readonly (TranslatableBlock | ContentBlock)[],
): string {
	const hash = createHash("sha256");
	for (const block of blocks) {
		// Stored ids: the digest is recorded while streaming, before any request maps them.
		const wire = assistantWireBlock(block, (id) => id);
		if (wire !== undefined) {
			hash.update(`${canonicalJson(wire)}\u0000`);
		}
	}
	return hash.digest("base64url").slice(0, 22);
}

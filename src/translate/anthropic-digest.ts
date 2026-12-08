import { createHash, type Hash } from "node:crypto";
import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import { isRecord } from "../core/is-record.js";
import { parseToolInput } from "./anthropic-tool-ids.js";
import type { TranslatableBlock } from "./resolved.js";

/**
 * Harness text standing in for a `redacted_thinking` block, which carries no readable reasoning.
 */
export const REDACTED_THINKING_TEXT = "[Reasoning redacted]";

/**
 * A short, stable identity for one thinking block's signature or redacted payload.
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

/** JSON with object keys sorted, so equal content always hashes equally. */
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

/** A wire block as the prefix check sees it: cache markers are not part of the prefix. */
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
 * Digest of the request-level part of every thinking block's prefix: the
 * `system` blocks, and the `tools` compared as a set (their order does not
 * matter to the check), without cache markers.
 *
 * @param system - the request's `system` blocks.
 * @param tools - the request's `tools`, when it sends any.
 * @returns the digest each message-level prefix digest starts from.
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
 * The wire block an assistant message's non-reasoning block is sent as;
 * undefined for blocks the Messages API does not accept there.
 * @param toolId - the id a tool call is sent with: {@link anthropicToolIds}
 * in a request, the stored id where the response-content digest is taken.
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
 * Digest of one assistant response's non-thinking content in wire form. A
 * thinking block that follows text or a tool call of its own response is bound
 * to that content too, so replay also requires the stored response to be
 * unchanged.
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

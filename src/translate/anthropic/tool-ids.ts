import { createHash } from "node:crypto";
import { isRecord } from "../../core/is-record.js";
import type { TranslatableMessage } from "../resolved.js";

/**
 * ツール呼び出しの生の JSON 引数を、Anthropic の `input` が取るオブジェクト形式へ変換する
 *
 * @param raw - ツール呼び出しの生の JSON 引数
 * @returns パースしたオブジェクト(オブジェクトでない場合や不正な JSON の場合は空オブジェクト)
 */
export function parseToolInput(raw: string): Record<string, unknown> {
	try {
		const parsed: unknown = JSON.parse(raw);
		return isRecord(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

/**
 * Messages API が `tool_use.id` と `tool_result.tool_use_id` で受け付ける ID
 */
const ANTHROPIC_TOOL_ID = /^[a-zA-Z0-9_-]+$/;

/**
 * {@link generatedToolId} が生成する ID の最大長
 */
const GENERATED_TOOL_ID_MAX_LENGTH = 64;

/**
 * 生成した ID の末尾に付ける Base64url ダイジェストの文字数（96ビット分）
 */
const GENERATED_TOOL_ID_DIGEST = 16;

/**
 * 拒否される ID の代わりに送る、受理される形式の ID
 *
 * @param id - API に拒否される保存済みの ID
 * @param attempt - 0、または今回のリクエストですでに使用されていた候補の数
 */
function generatedToolId(id: string, attempt: number): string {
	const digest = createHash("sha256")
		.update(attempt === 0 ? id : `${attempt}\u0000${id}`)
		.digest("base64url");
	const stem = id
		.replace(/[^a-zA-Z0-9_-]+/g, "_")
		.slice(0, GENERATED_TOOL_ID_MAX_LENGTH - GENERATED_TOOL_ID_DIGEST - 1);
	return `${stem}_${digest.slice(0, GENERATED_TOOL_ID_DIGEST)}`;
}

/**
 * 履歴にあるツール呼び出し ID を、呼び出し側と応答側の両方からすべて集める
 *
 * @param messages - リクエストのメッセージ
 * @returns 保存済みの ID の重複を除いた集合
 */
function storedToolIds(messages: readonly TranslatableMessage[]): Set<string> {
	const stored = new Set<string>();
	for (const message of messages) {
		for (const block of message.content) {
			if (block.type === "tool-call") {
				stored.add(String(block.id));
			} else if (block.type === "tool-result") {
				stored.add(String(block.toolCallId));
			}
		}
	}
	return stored;
}

/**
 * 1件のリクエスト内の全ツール呼び出しとツール結果のワイヤ ID
 *
 * @param messages - リクエストのメッセージ
 * @returns 保存済みのツール呼び出し ID に対応するワイヤ ID
 */
export function anthropicToolIds(
	messages: readonly TranslatableMessage[],
): (id: string) => string {
	const stored = storedToolIds(messages);
	const taken = new Set([...stored].filter((id) => ANTHROPIC_TOOL_ID.test(id)));
	const generated = new Map<string, string>();
	for (const id of stored) {
		if (ANTHROPIC_TOOL_ID.test(id)) {
			continue;
		}
		let attempt = 0;
		let wire = generatedToolId(id, attempt);
		while (taken.has(wire)) {
			wire = generatedToolId(id, ++attempt);
		}
		taken.add(wire);
		generated.set(id, wire);
	}
	return (id) => generated.get(id) ?? id;
}

import { createHash } from "node:crypto";
import { isRecord } from "../core/is-record.js";
import type { TranslatableMessage } from "./resolved.js";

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
		// The model produced malformed JSON; an empty object keeps the request valid.
		return {};
	}
}

/**
 * The ids the Messages API accepts in `tool_use.id` and
 * `tool_result.tool_use_id`. Any other id is refused with HTTP 400:
 * "messages.N.content.M.tool_use.id: String should match pattern '^[a-zA-Z0-9_-]+$'".
 */
const ANTHROPIC_TOOL_ID = /^[a-zA-Z0-9_-]+$/;

/** Longest id {@link generatedToolId} builds; Anthropic's own ids are shorter. */
const GENERATED_TOOL_ID_MAX_LENGTH = 64;

/** Base64url digest characters closing a generated id (96 bits). */
const GENERATED_TOOL_ID_DIGEST = 16;

/**
 * tool ロールのメッセージが応答する呼び出し ID を取り出す
 * メッセージ自身の対応付けフィールドを優先し、なければ source が指す呼び出しの ID を使う
 *
 * @param message - tool ロールのメッセージ
 * @returns 呼び出し ID(どちらにも無ければ undefined)
 */
export function toolMessageCallId(
	message: TranslatableMessage,
): string | undefined {
	return (
		message.toolCallId ??
		message.tool_call_id ??
		(message.source?.kind === "tool"
			? String(message.source.callId)
			: undefined)
	);
}

/**
 * The accepted id sent for a refused one: the original with every run of
 * refused characters replaced by `_`, cut short, then a digest of the whole
 * original. It stays readable next to the history, uses only accepted
 * characters (base64url included), and depends on nothing but the original
 * and the attempt. Requests already sent depend on this exact form: a change
 * rewrites the cached prefix and drops recorded thinking of switched sessions.
 * @param id - the stored id, which the API refuses.
 * @param attempt - 0, or how many candidates were already taken in this request.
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
 * Collect every tool-call id the history stores, as called or as answered.
 *
 * @param messages - the request's messages.
 * @returns the distinct stored ids.
 */
function storedToolIds(messages: readonly TranslatableMessage[]): Set<string> {
	const stored = new Set<string>();
	for (const message of messages) {
		const answered =
			message.role === "tool" ? toolMessageCallId(message) : undefined;
		if (answered !== undefined) {
			stored.add(answered);
		}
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
 * The wire id of every tool call and tool result in one request.
 *
 * A session can switch providers, so its history can hold calls another
 * route produced, with ids the Messages API refuses: the OpenAI Codex route
 * records `call_…|fc_…`. Such ids are rewritten here, in the request only;
 * the stored history keeps its own.
 *
 * - An accepted id is sent verbatim, so a request whose ids are all accepted
 *   is byte-identical to one built without this step.
 * - A refused id becomes {@link generatedToolId}. Its first candidate depends
 *   only on the original, so every request of a session sends the same id and
 *   the cached prefix and the thinking prefix check keep matching. Only a later
 *   call already holding that exact candidate (a 96-bit digest match) moves
 *   it: one cache miss, never a refused request.
 * - No two ids share a wire id: every accepted id is reserved first, and a
 *   generated id already taken is derived again. A call and the results that
 *   answer it carry the same stored id, so they stay paired whichever history
 *   format names the call.
 *
 * @param messages - the request's messages.
 * @returns the wire id of a stored tool-call id.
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

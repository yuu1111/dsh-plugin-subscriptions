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
 * Messages API が `tool_use.id` と `tool_result.tool_use_id` で受け付ける ID
 * それ以外の ID は HTTP 400 で拒否する
 * "messages.N.content.M.tool_use.id: String should match pattern '^[a-zA-Z0-9_-]+$'".
 */
const ANTHROPIC_TOOL_ID = /^[a-zA-Z0-9_-]+$/;

/**
 * {@link generatedToolId} が生成する ID の最大長
 *
 * Anthropic 自身の ID はそれより短い
 */
const GENERATED_TOOL_ID_MAX_LENGTH = 64;

/** 生成した ID の末尾に付ける Base64url ダイジェストの文字数（96ビット分） */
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
 * 拒否される ID の代わりに送る、受理される形式の ID
 *
 * 元の ID に含まれる無効な文字の
 * 連続部分をそれぞれ `_` に置き換えて短く切り詰め、元の ID 全体のダイジェストを付ける
 * 履歴の ID と見比べやすく、許可された文字だけを使い（base64url も使用可）、元の ID と
 * 試行回数だけで決まる
 *
 * 送信済みのリクエストはこの形式そのものに依存する
 *
 * 変更すると
 * キャッシュのプレフィックスが変わり、プロバイダーを切り替えたセッションに記録された
 * 推論が再送されなくなる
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
 * 1件のリクエスト内の全ツール呼び出しとツール結果のワイヤ ID
 *
 * セッションの途中でプロバイダーが切り替わると、別ルートで生成されたツール呼び出しの
 * うち、Messages API が拒否する ID が履歴に残っていることがある
 *
 * OpenAI Codex ルートは
 * `call_…|fc_…` を記録する
 *
 * こうした ID はリクエスト内でだけ書き換え、保存済みの履歴は
 * 変更しない
 *
 * - 受理される ID はそのまま送る
 * すべての ID が受理されるリクエストは、この処理を
 *   経由しない場合とバイト単位で一致する
 * - 拒否される ID には {@link generatedToolId} を使う
 * 最初の候補は元の ID だけで決まる
 *   ため、同じセッションでは毎回同じ ID を送信し、キャッシュのプレフィックスと推論の
 *   プレフィックス検証は引き続き一致する
 *
 * 後から追加された呼び出しがまったく同じ候補
 *   （96ビットのダイジェストが一致する ID）を先に持っている場合に限って変更する
 *   この場合はキャッシュミスが1回起こるが、リクエストは拒否されない
 * - 異なる ID に同じワイヤ ID は割り当てない
 * 受理される ID をすべて先に確保し、
 *   生成した ID がすでに使われている場合は生成し直す
 *
 * 呼び出しとそれに応答する結果は
 *   同じ保存済み ID を持つので、どの履歴形式で呼び出しを表していても対応が保たれる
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

import { createHash } from "node:crypto";
import { defined } from "../../core/defined.js";
import { isRecord } from "../../core/is-record.js";
import type { ResponsesRequestInput } from "../../translate/responses.js";
import { COPILOT_UNKNOWN_TOOL_OUTCOME } from "./constants.js";

const COPILOT_CHAT_CALL_ID_MAX_LENGTH = 40;
const COPILOT_RESPONSES_CALL_ID_MAX_LENGTH = 64;
const COPILOT_CALL_ID_PREFIX = "call_";
const COPILOT_CALL_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;

/**
 * リクエスト単位でツール呼び出し ID を正規化する
 *
 * 既に割り当てた ID は変えず、重複も起こさない
 * `^[a-zA-Z0-9_-]+$` に一致し、`maxLength` 以内で未使用の ID はそのまま使う
 * これにより、すべての ID が有効な履歴ではプロンプトキャッシュのプレフィックスが変わらない
 * 不正、空、長すぎる、または重複する ID には、過去の割り当てを変えずに SHA-256 から決定的に送信用 ID を生成する
 */
function createCopilotCallIdNormalizer(
	maxLength: number,
): (rawId: string) => string {
	const mapping = new Map<string, string>();
	const used = new Set<string>();
	const hashLength = maxLength - COPILOT_CALL_ID_PREFIX.length;
	return (rawId: string): string => {
		const existing = mapping.get(rawId);
		if (existing !== undefined) {
			return existing;
		}
		if (
			rawId.length > 0 &&
			rawId.length <= maxLength &&
			COPILOT_CALL_ID_PATTERN.test(rawId) &&
			!used.has(rawId)
		) {
			mapping.set(rawId, rawId);
			used.add(rawId);
			return rawId;
		}
		let attempt = 0;
		let candidate: string;
		do {
			const hash = createHash("sha256");
			if (attempt > 0) {
				hash.update(String(attempt)).update("\0");
			}
			const digest = hash.update(rawId).digest("hex");
			candidate = `${COPILOT_CALL_ID_PREFIX}${digest.slice(0, hashLength)}`;
			attempt += 1;
		} while (used.has(candidate));
		mapping.set(rawId, candidate);
		used.add(candidate);
		return candidate;
	};
}

/**
 * Chat Completions のツール呼び出しの `function.arguments` を、JSON オブジェクトを表す有効な文字列にする
 * 有効な文字列はプロンプトキャッシュのバイト列を保つため、そのまま返す
 *
 * 空、空白のみ、形式が不正、
 * またはオブジェクトを表さない場合は `'{}'` に置き換え、Copilot の Gemini/Claude ブリッジで JSON の解析に失敗しないようにする
 */
function normalizeChatToolArguments(raw: unknown): string {
	if (typeof raw !== "string") {
		return "{}";
	}
	const trimmed = raw.trim();
	if (trimmed.length === 0) {
		return "{}";
	}
	try {
		const parsed: unknown = JSON.parse(trimmed);
		if (
			typeof parsed === "object" &&
			parsed !== null &&
			!Array.isArray(parsed)
		) {
			return raw;
		}
	} catch {
		// Malformed JSON falls back to an empty JSON object string.
	}
	return "{}";
}

/** コンテンツ部品の配列を変更せず、空または空白のみのテキスト部品を除外する */
function filterNonEmptyContentParts(parts: readonly unknown[]): unknown[] {
	return parts.filter((part) => {
		if (!isRecord(part)) {
			return false;
		}
		if (part.type === "text") {
			return typeof part.text === "string" && part.text.trim().length > 0;
		}
		return true;
	});
}

type CallIdNormalizer = ReturnType<typeof createCopilotCallIdNormalizer>;

/**
 * メッセージから空の部品を除いたコンテンツ
 *
 * @param content - 通信形式のメッセージのコンテンツ
 * @returns 除外した部品がなければ元の値、あれば除外後の部品
 *   空でない部品が残らなければ undefined
 */
function nonEmptyContent(content: unknown): unknown {
	if (typeof content === "string") {
		return content.trim().length === 0 ? undefined : content;
	}
	if (Array.isArray(content)) {
		const filtered = filterNonEmptyContentParts(content);
		if (filtered.length === 0) {
			return undefined;
		}
		return filtered.length === content.length ? content : filtered;
	}
	return undefined;
}

/**
 * アシスタントのツール呼び出し 1 件の ID と引数を正規化する
 *
 * @param call - 通信形式のツール呼び出し
 * @param normalizeId - 呼び出し ID の正規化関数
 * @returns 変更がなければ元のオブジェクト
 */
function normalizeChatToolCall(
	call: Record<string, unknown>,
	normalizeId: CallIdNormalizer,
): Record<string, unknown> {
	const rawId = typeof call.id === "string" ? call.id : "";
	const nextId = normalizeId(rawId);
	const fn = isRecord(call.function) ? call.function : undefined;
	const nextArgs =
		fn === undefined ? undefined : normalizeChatToolArguments(fn.arguments);
	const idChanged = nextId !== call.id;
	const argsChanged = fn !== undefined && nextArgs !== fn.arguments;
	if (!idChanged && !argsChanged) {
		return call;
	}
	return {
		...call,
		id: nextId,
		...(fn === undefined
			? {}
			: { function: argsChanged ? { ...fn, arguments: nextArgs } : fn }),
	};
}

/**
 * アシスタントメッセージを 1 件補正する
 *
 * @param message - 通信形式のアシスタントメッセージ
 * @param normalizeId - 呼び出し ID の正規化関数
 * @returns 補正後のメッセージ
 *   除外する場合は undefined
 */
function cleanAssistantMessage(
	message: Record<string, unknown>,
	normalizeId: CallIdNormalizer,
): Record<string, unknown> | undefined {
	const rawCalls = Array.isArray(message.tool_calls)
		? (message.tool_calls as Record<string, unknown>[])
		: undefined;
	if (rawCalls === undefined || rawCalls.length === 0) {
		const next = nonEmptyContent(message.content);
		if (next === undefined) {
			return undefined;
		}
		return next === message.content ? message : { ...message, content: next };
	}
	const normalizedCalls = rawCalls.map((call) =>
		normalizeChatToolCall(call, normalizeId),
	);
	const callsChanged = normalizedCalls.some(
		(call, index) => call !== rawCalls[index],
	);
	return callsChanged ? { ...message, tool_calls: normalizedCalls } : message;
}

/**
 * 通信形式のメッセージを 1 件補正する
 *
 * @param message - 通信形式のメッセージ
 * @param normalizeId - 呼び出し ID の正規化関数
 * @returns 補正後のメッセージ
 *   除外する場合は undefined
 */
function cleanChatMessage(
	message: Record<string, unknown>,
	normalizeId: CallIdNormalizer,
): Record<string, unknown> | undefined {
	const role = message.role;
	if (role === "user" || role === "developer") {
		const next = nonEmptyContent(message.content);
		if (next === undefined) {
			return undefined;
		}
		return role === "user" && next === message.content
			? message
			: { ...message, role: "user", content: next };
	}
	if (role === "tool") {
		if (typeof message.tool_call_id !== "string") {
			return undefined;
		}
		const nextId = normalizeId(message.tool_call_id);
		return nextId === message.tool_call_id
			? message
			: { ...message, tool_call_id: nextId };
	}
	if (role === "assistant") {
		return cleanAssistantMessage(message, normalizeId);
	}
	return message;
}

/**
 * アシスタントの一連のツール呼び出しに対する結果を、その呼び出し元メッセージの直後にまとめて追加する
 *
 * @param out - 結果を呼び出し順に追加し、その後に保留したメッセージを追加する出力先
 * @param cleaned - 補正済みのメッセージ
 * @param start - アシスタントメッセージの次のインデックス
 * @param toolCalls - ひとまとまりのツール呼び出し
 * @returns ひとまとまりの呼び出しの処理を終えた直後のインデックス
 */
function appendToolBatch(
	out: Record<string, unknown>[],
	cleaned: readonly Record<string, unknown>[],
	start: number,
	toolCalls: readonly Record<string, unknown>[],
): number {
	const expectedOrder: string[] = [];
	for (const call of toolCalls) {
		if (typeof call.id === "string" && !expectedOrder.includes(call.id)) {
			expectedOrder.push(call.id);
		}
	}
	const matchedTools: Record<string, unknown>[] = [];
	const answered = new Set<string>();
	const deferred: Record<string, unknown>[] = [];
	let index = start;
	while (index < cleaned.length && cleaned[index]?.role !== "assistant") {
		const next = defined(cleaned[index], "cleaned[index] is missing");
		if (next.role !== "tool") {
			deferred.push(next);
		} else if (
			typeof next.tool_call_id === "string" &&
			expectedOrder.includes(next.tool_call_id) &&
			!answered.has(next.tool_call_id)
		) {
			answered.add(next.tool_call_id);
			matchedTools.push(next);
		}
		index += 1;
	}
	out.push(...matchedTools);
	for (const id of expectedOrder) {
		if (!answered.has(id)) {
			out.push({
				role: "tool",
				tool_call_id: id,
				content: COPILOT_UNKNOWN_TOOL_OUTCOME,
			});
		}
	}
	out.push(...deferred);
	return index;
}

/**
 * 各ツールの結果を対応するアシスタントの一連の呼び出しの直後に集め、呼び出し元のない結果を除外する
 *
 * @param cleaned - 補正済みのメッセージ
 * @returns 並べ直したメッセージ
 */
function regroupToolMessages(
	cleaned: readonly Record<string, unknown>[],
): Record<string, unknown>[] {
	const out: Record<string, unknown>[] = [];
	let index = 0;
	while (index < cleaned.length) {
		const current = defined(cleaned[index], "cleaned[index] is missing");
		index += 1;
		if (current.role === "tool") {
			// Orphan tool result with no preceding assistant tool_calls batch.
			continue;
		}
		out.push(current);
		const toolCalls =
			current.role === "assistant" && Array.isArray(current.tool_calls)
				? (current.tool_calls as Record<string, unknown>[])
				: undefined;
		if (toolCalls !== undefined && toolCalls.length > 0) {
			index = appendToolBatch(out, cleaned, index, toolCalls);
		}
	}
	return out;
}

/**
 * Copilot `/chat/completions` のメッセージをリクエスト単位で補正し、呼び出しと結果の対応を整える
 * 保存済みの履歴と、副作用のない `toChatMessages` の変換は変更しない
 *
 * 送信直前に補正することで、
 * プロバイダーをまたいだ履歴（Codex → Copilot Gemini/Claude など）を Copilot ゲートウェイの要件に合わせる
 * 1. 空のテキストしか含まない `assistant`（`tool_calls` なし）および `user` メッセージを除外する
 *    （Responses 由来の無出力を示す `{ type: 'text', text: '' }` ブロックなど）
 * 2. `developer` メッセージを `user` に置き換える
 * 手前での除外を行わないホストでも、
 *    OpenAI 系以外の Copilot モデルが拒否しないようにするため
 * 3. `tool_calls[].function.arguments` を JSON オブジェクトを表す有効な文字列に正規化する
 * 4. `tool_call_id`（`^[a-zA-Z0-9_-]+$`、40 文字以下）を決定的に正規化する
 * 既存の割り当ては変えず、重複も起こさない
 * 5. 一連の `assistant.tool_calls` に応答する `role: 'tool'` を、対応するアシスタントメッセージの直後に集める
 *    途中に差し込まれた `tool` 以外のメッセージ（`goal` や `model-selection` のコンテキスト注入など）は、
 *    連続する `tool` メッセージの後へ移す
 *
 * 結果がない呼び出し ID には結果不明の `role: 'tool'` を補い、
 *    呼び出し元がないか重複している `role: 'tool'` は除外する
 *
 * @param messages - 通信形式に変換した Chat Completions メッセージ
 * @returns Copilot `/chat/completions` に送信できる補正済みのメッセージ
 */
export function sanitizeCopilotChatMessages(
	messages: readonly Record<string, unknown>[],
): Record<string, unknown>[] {
	const normalizeId = createCopilotCallIdNormalizer(
		COPILOT_CHAT_CALL_ID_MAX_LENGTH,
	);
	const cleaned: Record<string, unknown>[] = [];
	for (const message of messages) {
		const next = cleanChatMessage(message, normalizeId);
		if (next !== undefined) {
			cleaned.push(next);
		}
	}
	return regroupToolMessages(cleaned);
}

/**
 * Responses 入力から、呼び出し側と出力側それぞれの呼び出し ID を集める
 *
 * @param items - 正規化済みの Responses 入力項目
 * @returns 呼び出し側と出力側それぞれの ID、および出力側で ID の重複があるかどうか
 */
function collectResponsesCallIds(items: ResponsesRequestInput["input"]): {
	calls: Set<string>;
	outputs: Set<string>;
	hasDuplicateOutput: boolean;
} {
	const calls = new Set<string>();
	const outputs = new Set<string>();
	let hasDuplicateOutput = false;
	for (const item of items) {
		if (typeof item.call_id !== "string") {
			continue;
		}
		if (item.type === "function_call") {
			calls.add(item.call_id);
		} else if (item.type === "function_call_output") {
			hasDuplicateOutput ||= outputs.has(item.call_id);
			outputs.add(item.call_id);
		}
	}
	return { calls, outputs, hasDuplicateOutput };
}

/**
 * 各呼び出しに出力が 1 つだけ対応するようにする
 *
 * 呼び出し元がないか重複している出力を除外し、
 * 出力がない呼び出しの直後には結果不明の出力を挿入する
 *
 * @param items - 正規化済みの Responses 入力項目
 * @param calls - 呼び出しの ID
 * @param missing - 出力がない呼び出しの ID
 *   この処理で消費する
 * @returns 呼び出しと出力の対応を整えた項目
 */
function balanceResponsesItems(
	items: ResponsesRequestInput["input"],
	calls: ReadonlySet<string>,
	missing: Set<string>,
): ResponsesRequestInput["input"] {
	const balanced: ResponsesRequestInput["input"] = [];
	const emittedOutputs = new Set<string>();
	for (const item of items) {
		if (item.type === "function_call_output") {
			if (
				typeof item.call_id === "string" &&
				calls.has(item.call_id) &&
				!emittedOutputs.has(item.call_id)
			) {
				emittedOutputs.add(item.call_id);
				balanced.push(item);
			}
			continue;
		}
		balanced.push(item);
		if (
			item.type === "function_call" &&
			typeof item.call_id === "string" &&
			missing.delete(item.call_id)
		) {
			emittedOutputs.add(item.call_id);
			balanced.push({
				type: "function_call_output",
				call_id: item.call_id,
				output: COPILOT_UNKNOWN_TOOL_OUTCOME,
			});
		}
	}
	return balanced;
}

/**
 * Copilot `/responses` の入力項目をリクエスト単位で正規化し、ツール呼び出しと出力の対応を整える
 * `call_id` を `^[a-zA-Z0-9_-]+$` に一致する 64 文字以下の値に補正する
 *
 * 既存の割り当ては変えず、重複も起こさない
 * 出力がない `function_call` の直後に結果不明の `function_call_output` を挿入し、
 * 呼び出し元がないか重複している `function_call_output` を除外する
 *
 * @param input - 通信形式に変換した Responses の入力項目
 * @returns 補正し、呼び出しと出力の対応を整えた Responses の入力項目
 */
export function sanitizeCopilotResponsesInput(
	input: ResponsesRequestInput["input"],
): ResponsesRequestInput["input"] {
	const normalizeId = createCopilotCallIdNormalizer(
		COPILOT_RESPONSES_CALL_ID_MAX_LENGTH,
	);
	const normalized = input.map((item) => {
		if (
			(item.type === "function_call" || item.type === "function_call_output") &&
			typeof item.call_id === "string"
		) {
			const nextId = normalizeId(item.call_id);
			return nextId === item.call_id ? item : { ...item, call_id: nextId };
		}
		return item;
	});
	const { calls, outputs, hasDuplicateOutput } =
		collectResponsesCallIds(normalized);
	const missing = new Set([...calls].filter((callId) => !outputs.has(callId)));
	if (
		missing.size === 0 &&
		!hasDuplicateOutput &&
		[...outputs].every((callId) => calls.has(callId))
	) {
		return normalized;
	}
	return balanceResponsesItems(normalized, calls, missing);
}

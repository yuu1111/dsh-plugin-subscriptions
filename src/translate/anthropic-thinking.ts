import type { LlmError } from "@deepseek-ai/dsh-llm";
import { replayDigest, responseContentDigest } from "./anthropic-digest.js";
import type {
	AnthropicReplayResponse,
	ThinkingBinding,
} from "./anthropic-types.js";
import type { TranslatableMessage } from "./resolved.js";

/**
 * 1件のリクエストで推論を再送するための情報
 *
 * 送信先のルートと具体的なモデル、および
 * 当該リクエストの `system` と `tools` の {@link requestBaseDigest} を含む
 *
 * このプラグインでは安全側に倒し、推論が生成されたときと同一のプロバイダー、アカウント、
 * モデルにだけ再送する
 *
 * アカウントは {@link streamAccountWithReplay} で扱う
 * モデルをまたいだ推論の再送に対応するモデルもあるが、このプラグインでは有効にしない
 */
export interface ThinkingReplayContext {
	provider: string;
	model: string;
	base: string;
	// Send no thinking at all: the one-time fallback after the API refused replayed thinking.
	disabled?: boolean;
}

/** 保存済みで、再送の候補になる推論ブロック1件 */
interface ThinkingCandidate {
	// The wire block to send.
	block: Record<string, unknown>;
	digest: string;
	// The thinking block it followed when produced; null for none.
	predecessor: string | null;
	// Index into {@link ReplayHistory.responses}.
	response: number;
}

/**
 * このルートとモデルの保存済みレスポンス1件
 *
 * エンベロープを読み取れるものに限る
 */
interface StoredResponse {
	binding: Partial<ThinkingBinding>;
	// The response's own content is what it was when its thinking was produced.
	contentIntact: boolean;
	// Running prefix digest where the response starts in this request (set while assembling).
	prefixHere?: string;
	// Index of the wire message holding the response's first block (set while assembling).
	wireMessage?: number;
}

/**
 * 1 つの履歴についての、1 つのリクエスト向けリプレイメタデータ
 */
export interface ReplayHistory {
	responses: StoredResponse[];
	candidates: ThinkingCandidate[];
	// Response index of each assistant message (by message index) that has an envelope.
	responseOf: Map<number, number>;
	// Candidate index of each replayable reasoning block, by message index then content position.
	slots: Map<number, Map<number, number>>;
}

/** このルートとモデルのものと確認済みのアシスタントメッセージ1件のエンベロープ */
interface ReadableEnvelope {
	binding: Partial<ThinkingBinding>;
	contentIntact: boolean;
	entries: unknown[];
}

/**
 * 今回のリクエストと同じルートおよびモデルのアシスタントメッセージから、リプレイ用の
 * エンベロープを読み取る
 *
 * @param message - 履歴内のメッセージ1件
 * @param replay - リクエストのルートとモデル
 * @returns 読み取れるエンベロープ
 *   メッセージに含まれなければ undefined
 */
function readEnvelope(
	message: TranslatableMessage,
	replay: ThinkingReplayContext,
): ReadableEnvelope | undefined {
	if (message.role !== "assistant") {
		return undefined;
	}
	const source = message.source;
	if (
		source?.kind !== "model" ||
		source.provider !== replay.provider ||
		source.model !== replay.model
	) {
		return undefined;
	}
	const state = source.replayState;
	if (state === null || typeof state !== "object") {
		return undefined;
	}
	const envelope = state as { response?: unknown; blocks?: unknown };
	const response = envelope.response as
		| Partial<AnthropicReplayResponse>
		| null
		| undefined;
	if (
		response === null ||
		typeof response !== "object" ||
		response.kind !== "anthropic" ||
		response.version !== 2
	) {
		return undefined;
	}
	const entries = envelope.blocks;
	if (!Array.isArray(entries) || entries.length !== message.content.length) {
		return undefined;
	}
	const binding: Partial<ThinkingBinding> = {
		...(typeof response.prefix === "string" ? { prefix: response.prefix } : {}),
		...(response.prev === null || typeof response.prev === "string"
			? { prev: response.prev }
			: {}),
		...(response.reset === true ? { reset: true as const } : {}),
	};
	return {
		binding,
		contentIntact:
			typeof response.content === "string" &&
			response.content === responseContentDigest(message.content),
		entries,
	};
}

/**
 * 保存済みの推論エントリ1件を再送するためのワイヤブロックとダイジェストを作る
 *
 * @param entry - ブロックの保存済みリプレイ用エントリ
 * @param text - 受信時の推論テキスト
 * @returns ワイヤブロックとそのダイジェスト
 *   署名がないブロックなら undefined
 */
function replayWire(
	entry: Record<string, unknown> | null | undefined,
	text: string,
): { wire: Record<string, unknown>; digest: string } | undefined {
	if (entry === null || typeof entry !== "object") {
		return undefined;
	}
	if (typeof entry.redactedData === "string" && entry.redactedData.length > 0) {
		return {
			wire: { type: "redacted_thinking", data: entry.redactedData },
			digest: replayDigest(entry.redactedData),
		};
	}
	if (typeof entry.signature === "string" && entry.signature.length > 0) {
		// The text goes back exactly as it was received, with its signature.
		return {
			wire: { type: "thinking", thinking: text, signature: entry.signature },
			digest: replayDigest(entry.signature),
		};
	}
	return undefined;
}

/**
 * 1件のレスポンスのうち、再送可能な推論ブロックを候補として登録する
 *
 * @param history - 組み立て中の履歴
 *   元のオブジェクトに追加する
 * @param message - アシスタントメッセージ
 * @param envelope - メッセージから読み取ったエンベロープ
 * @param responseIndex - メッセージのレスポンス記録のインデックス
 * @returns 再送可能な各ブロックの候補インデックス
 *   キーはコンテンツ内の位置
 */
function registerCandidates(
	history: ReplayHistory,
	message: TranslatableMessage,
	envelope: ReadableEnvelope,
	responseIndex: number,
): Map<number, number> {
	// The first thinking block followed whatever the request sent last; each
	// later one follows the previous thinking block of the same response.
	let predecessor: string | null | undefined = envelope.binding.prev;
	const slots = new Map<number, number>();
	for (const [position, block] of message.content.entries()) {
		if (block.type !== "reasoning") {
			continue;
		}
		const replayable = replayWire(
			envelope.entries[position] as Record<string, unknown> | null | undefined,
			block.text,
		);
		if (replayable !== undefined && predecessor !== undefined) {
			slots.set(
				position,
				history.candidates.push({
					block: replayable.wire,
					digest: replayable.digest,
					predecessor,
					response: responseIndex,
				}) - 1,
			);
		}
		// An unsigned block breaks the chain: nothing after it in this response can be placed.
		predecessor = replayable?.digest;
	}
	return slots;
}

/**
 * 履歴に保存されたリプレイメタデータを読み取る
 * 対象はリクエスト自身のルートとモデルの応答だけ
 *
 * @param messages - 履歴のメッセージ
 * @param replay - リクエストのルートとモデル(未指定ならメタデータは空)
 * @returns 履歴のリプレイメタデータ
 */
export function replayHistory(
	messages: readonly TranslatableMessage[],
	replay: ThinkingReplayContext | undefined,
): ReplayHistory {
	const history: ReplayHistory = {
		responses: [],
		candidates: [],
		responseOf: new Map(),
		slots: new Map(),
	};
	if (replay === undefined) {
		return history;
	}
	for (const [messageIndex, message] of messages.entries()) {
		const envelope = readEnvelope(message, replay);
		if (envelope === undefined) {
			continue;
		}
		const index =
			history.responses.push({
				binding: envelope.binding,
				contentIntact: envelope.contentIntact,
			}) - 1;
		history.responseOf.set(messageIndex, index);
		const slots = registerCandidates(history, message, envelope, index);
		if (slots.size > 0) {
			history.slots.set(messageIndex, slots);
		}
	}
	return history;
}

/**
 * 候補を引き続き送信できるかどうか
 *
 * レスポンスが拒否応答より前のものでなく、
 * 内容が変わっておらず、プレフィックスが今回のリクエストと一致するときに送信できる
 *
 * @param history - 履歴のリプレイ用メタデータ
 * @param barrier - 拒否が記録された最新のレスポンスのインデックス
 *   なければ -1
 * @param index - 候補のインデックス
 * @returns 候補を送信できる場合は true
 */
function usableCandidate(
	history: ReplayHistory,
	barrier: number,
	index: number,
): boolean {
	const candidate = history.candidates[index];
	const response =
		candidate === undefined ? undefined : history.responses[candidate.response];
	if (candidate === undefined || response === undefined) {
		return false;
	}
	return (
		candidate.response >= barrier &&
		response.contentIntact &&
		response.binding.prefix !== undefined &&
		response.binding.prefix === response.prefixHere
	);
}

/**
 * 記録された直前のブロックのダイジェストと一致する、最新の候補のインデックス
 *
 * @param history - 履歴のリプレイ用メタデータ
 * @param at - この候補より前を探索する
 * @param predecessor - 探すダイジェスト
 * @returns 候補のインデックス
 *   一致する候補がなければ -1
 */
function findPredecessor(
	history: ReplayHistory,
	at: number,
	predecessor: string,
): number {
	for (let earlier = at - 1; earlier >= 0; earlier--) {
		if (history.candidates[earlier]?.digest === predecessor) {
			return earlier;
		}
	}
	return -1;
}

/**
 * 送信する推論ブロックを選ぶ
 *
 * API が再送ブロックを受理するには、そのプレフィックスが生成時と同じであり、
 * 直前に送った推論ブロックも生成時の直前のブロックと一致する必要がある
 *
 * 残すブロックは
 * 元の並びの中で途切れず連続していなければならない
 *
 * 最初や最後は省けるが、途中は省けない
 * 後続のブロックは省いたブロックなしで生成されているため、一度省いたブロックは戻せない
 * そこで、プレフィックスがまだ一致する最新のブロックから、記録された直前のブロックを
 * 順にさかのぼり、欠落したブロック、変更されたブロック、または拒否応答より前の
 * ブロックに突き当たったところで止める
 *
 * @param history - 履歴のリプレイ用メタデータ
 * @param replay - リクエストのルートとモデル
 *   省略すると何も送信しない
 * @returns 送信する候補のインデックス
 */
export function selectThinking(
	history: ReplayHistory,
	replay: ThinkingReplayContext | undefined,
): Set<number> {
	const chosen = new Set<number>();
	if (replay === undefined || replay.disabled === true) {
		return chosen;
	}
	const barrier = history.responses.findLastIndex(
		(response) => response.binding.reset === true,
	);
	const usable = (index: number): boolean =>
		usableCandidate(history, barrier, index);
	let at = history.candidates.findLastIndex((_, index) => usable(index));
	while (at >= 0) {
		chosen.add(at);
		const current = history.candidates[at];
		if (current === undefined) {
			break;
		}
		const predecessor = current.predecessor;
		if (predecessor === null) {
			break;
		}
		const previous = findPredecessor(history, at, predecessor);
		at = previous !== -1 && usable(previous) ? previous : -1;
	}
	return chosen;
}

/**
 * HTTP の失敗が、再送した推論ブロックを API に拒否されたためかどうかを判定する
 * 対象は "messages.N.content.M: Invalid signature in thinking block"（検証できない署名、
 * または別のプレフィックスに関連付けられた署名）か、無効な `redacted_thinking`
 * ペイロード
 *
 * 同じ本文を再送しても同じ失敗が起きるが、再送対象の推論を除けば
 * 同じ失敗は起きない
 *
 * @param error - 判定対象の失敗
 * @returns 再送した thinking ブロックの拒否なら true
 */
export function isRefusedThinkingError(error: LlmError): boolean {
	return (
		error.failure.status === 400 &&
		/Invalid `(?:signature|data)` in `(?:redacted_)?thinking` block/.test(
			error.message,
		)
	);
}

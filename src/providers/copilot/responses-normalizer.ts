import type { ReasoningReplayItem } from "../../translate/openai/responses.js";
import type { ResponsesStreamEvent } from "../../translate/openai/responses-events.js";

/**
 * 完了済み推論アイテムの再送用データ
 *
 * ゲートウェイが `response.output_item.done` で送ったアイテム全体を保持する
 * 内容は元の ID（安定したキーへ書き換える前に記録）、要約の各部分、ステータス、暗号化済みペイロード
 * Responses の入力スキーマでは推論アイテムの `id` と `summary` が必須である
 * ID または暗号化データがないアイテムは再送できないため、不正なアイテムを入力するよりも再送を省く
 */
function completedReasoningItem(
	item: NonNullable<ResponsesStreamEvent["item"]>,
): ReasoningReplayItem | undefined {
	if (
		typeof item.encrypted_content !== "string" ||
		item.encrypted_content.length === 0
	) {
		return undefined;
	}
	if (typeof item.id !== "string" || item.id.length === 0) {
		return undefined;
	}
	return {
		type: "reasoning",
		id: item.id,
		...(Array.isArray(item.summary) ? { summary: item.summary } : {}),
		...(typeof item.status === "string" && item.status.length > 0
			? { status: item.status }
			: {}),
		encrypted_content: item.encrypted_content,
	};
}

/**
 * Copilot の Responses ゲートウェイが発行したアイテム ID を、アイテムごとに変わらないキーへ書き換える
 * chatgpt.com の Responses バックエンドと異なり、Copilot のゲートウェイは 1 応答のイベントごとに別々の
 * 不透明な `item.id`/`item_id` を発行する（`added`、各差分、`done` ですべて異なる）
 * そのままでは共通変換処理が ID でブロックを組み立てられず、テキストの断片ごとにブロックが作られ、
 * `done` で重複が生じる
 *
 * 関数呼び出しの引数が `done` で初めてまとまって届く場合
 * （差分には空文字列が入る）は、空の引数で呼び出しの組み立てが終わってしまう
 * そこで、応答の出力配列での位置を示すイベントの `output_index` をキーに使う
 * 並列ツール呼び出しのように複数のアイテムのイベントが入り交じり、ID がイベントごとに変わっても、この位置は変わらない
 * `output_index` がない場合は直近の `output_item.added` のキーを使う
 *
 * これは同じアイテムのイベントが連続する
 * 場合にのみ正しく、フィールドを省くゲートウェイ向けに、イベントが入り交じる場合への対応前の挙動を残したもの
 * `added` がまだ届いていなければ従来どおり `copilot-item-0` を使う
 * 関数呼び出しの識別には、ゲートウェイ内で変わらない `call_id` も使う
 */
export class CopilotResponsesItemNormalizer {
	private adds = 0;
	private lastKey = "copilot-item-0";
	private capturedCallIds: string[] = [];
	private capturedReasoning: ReasoningReplayItem[] = [];

	constructor(
		private readonly onCaptured?: (
			callIds: string[],
			items: ReasoningReplayItem[],
		) => void,
	) {}

	private keyFor(event: ResponsesStreamEvent): string {
		return event.output_index !== undefined
			? `copilot-item-${String(event.output_index)}`
			: this.lastKey;
	}

	push(event: ResponsesStreamEvent): ResponsesStreamEvent {
		if (event.type === "response.output_item.added") {
			return this.onItemAdded(event);
		}
		if (event.type === "response.output_item.done") {
			return this.onItemDone(event);
		}
		if (event.type === "response.completed") {
			this.onCompleted();
			return event;
		}
		if (event.item_id === undefined) {
			return event;
		}
		return { ...event, item_id: this.keyFor(event) };
	}

	private onItemAdded(event: ResponsesStreamEvent): ResponsesStreamEvent {
		this.adds += 1;
		const key =
			event.output_index !== undefined
				? `copilot-item-${String(event.output_index)}`
				: `copilot-item-${String(this.adds)}`;
		this.lastKey = key;
		const item = event.item;
		if (
			item?.type === "function_call" &&
			typeof item.call_id === "string" &&
			item.call_id.length > 0
		) {
			this.capturedCallIds.push(item.call_id);
		}
		return item === undefined
			? event
			: { ...event, item: { ...item, id: key } };
	}

	private onItemDone(event: ResponsesStreamEvent): ResponsesStreamEvent {
		const item = event.item;
		if (item?.type === "reasoning") {
			const captured = completedReasoningItem(item);
			if (captured !== undefined) {
				this.capturedReasoning.push(captured);
			}
		}
		return item === undefined
			? event
			: { ...event, item: { ...item, id: this.keyFor(event) } };
	}

	private onCompleted(): void {
		if (this.capturedCallIds.length > 0 && this.capturedReasoning.length > 0) {
			this.onCaptured?.(this.capturedCallIds, this.capturedReasoning);
		}
		this.capturedCallIds = [];
		this.capturedReasoning = [];
	}
}

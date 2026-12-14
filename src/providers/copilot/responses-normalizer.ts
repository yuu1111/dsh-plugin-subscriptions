import type { ReasoningReplayItem } from "../../translate/openai/responses.js";
import type { ResponsesStreamEvent } from "../../translate/openai/responses-events.js";

/**
 * 完了済み推論アイテムの再送用データ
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
 */
export class CopilotResponsesItemNormalizer {
	private adds = 0;
	private lastKey = "copilot-item-0";
	private capturedCallIds: string[] = [];
	private capturedReasoning: ReasoningReplayItem[] = [];

	constructor(
		private readonly onCaptured: (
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
			this.onCaptured(this.capturedCallIds, this.capturedReasoning);
		}
		this.capturedCallIds = [];
		this.capturedReasoning = [];
	}
}

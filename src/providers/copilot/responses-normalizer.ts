import type { ReasoningReplayItem } from "../../translate/responses.js";
import type { ResponsesStreamEvent } from "../../translate/responses-events.js";

/**
 * The replayable form of one completed reasoning item: the COMPLETE item as
 * the gateway delivered it on `response.output_item.done` — its ORIGINAL id
 * (captured before the stable-key rewrite), summary parts, status, and the
 * encrypted payload. A reasoning item's `id` and `summary` are not optional
 * in the Responses input schema, so an item missing its id or its blob is
 * not replayable and degrades to the no-replay path instead of risking an
 * invalid input item.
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
 * Rewrite Copilot's Responses-gateway item ids into stable per-item keys.
 * Unlike chatgpt.com's Responses backend, the Copilot gateway mints a FRESH
 * opaque `item.id`/`item_id` on every event of one response (the `added`,
 * each delta, and the `done` all differ), which defeats id-keyed block
 * assembly in the shared translator: text fragments would each open their
 * own block, `done` would synthesize duplicates, and a function call whose
 * arguments arrive whole only on `done` (the deltas carry empty strings)
 * would close empty. The stable key derives from the event's `output_index`
 * — the item's position in the response's output array, which survives the
 * gateway's per-event id churn even when two items' events interleave on
 * the wire (parallel tool calls do exactly that). Events without an
 * `output_index` fall back to the key of the last `output_item.added`, which
 * is only correct while one item's events stay contiguous — the pre-
 * interleaving behavior, kept for gateways that omit the field; with no
 * `added` seen yet they key to `copilot-item-0` as before. Function-call
 * identity additionally rides the gateway-stable `call_id`.
 */
export class CopilotResponsesItemNormalizer {
	private adds = 0;
	private lastKey = "copilot-item-0";
	// Call ids and completed reasoning items collected for the open response.
	private capturedCallIds: string[] = [];
	private capturedReasoning: ReasoningReplayItem[] = [];

	// @param onCaptured - fired at each `response.completed` that produced BOTH
	//   function calls and completed reasoning items, receiving the response's
	//   call ids and replayable reasoning items so the adapter can replay them
	//   on the next request.
	constructor(
		private readonly onCaptured?: (
			callIds: string[],
			items: ReasoningReplayItem[],
		) => void,
	) {}

	// [2026-08-23]-[a single arrival-order ordinal mis-buckets every event after
	// a second item's `added`, mangling interleaved parallel tool calls;
	// output_index is the only correlator the gateway keeps stable]-[changes
	// keys only for streams that carry output_index; no-index streams keep the
	// old last-added-key behavior byte for byte]
	private keyFor(event: ResponsesStreamEvent): string {
		return event.output_index !== undefined
			? `copilot-item-${String(event.output_index)}`
			: this.lastKey;
	}

	// Rewrite one parsed Responses event.
	// @param event - the event as parsed off the wire.
	// @returns the event with a stable item key.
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

	// Assign a stable key to a newly added item and capture function call ids.
	// @param event - the `response.output_item.added` event.
	// @returns the event with the item re-keyed.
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

	// Capture a finished reasoning item, then re-key the item.
	// @param event - the `response.output_item.done` event.
	// @returns the event with the item re-keyed.
	private onItemDone(event: ResponsesStreamEvent): ResponsesStreamEvent {
		const item = event.item;
		if (item?.type === "reasoning") {
			// Capture runs BEFORE the stable-key rewrite: the replay item must
			// carry the item's original gateway id, not the translator key.
			const captured = completedReasoningItem(item);
			if (captured !== undefined) {
				this.capturedReasoning.push(captured);
			}
		}
		return item === undefined
			? event
			: { ...event, item: { ...item, id: this.keyFor(event) } };
	}

	// Hand over the captured bundle at the end of a response.
	private onCompleted(): void {
		// Both sides present is the only replayable response; clear either way —
		// one SSE stream may carry multiple responses.
		if (this.capturedCallIds.length > 0 && this.capturedReasoning.length > 0) {
			this.onCaptured?.(this.capturedCallIds, this.capturedReasoning);
		}
		this.capturedCallIds = [];
		this.capturedReasoning = [];
	}
}

import type {
	ContentBlock,
	Message,
	RequestMessage,
} from "@deepseek-ai/dsh-llm";
import type { Session, SessionEvent } from "@deepseek-ai/dsh-session";
import { isReplacementSurfaceEvent } from "@deepseek-ai/dsh-session";
import { isRecord } from "../../core/is-record.js";

const PLACEHOLDER = "[Codex native compaction checkpoint]";
const FORMAT = "subscriptions/codex-native-checkpoint-v1:";
const MAX_CHARS = 32 * 1024 * 1024;
const MAX_ITEMS = 8192;

type CheckpointSession = Pick<Session, "readEvents" | "deriveEventMessage">;
export type GetSession = (id: string) => CheckpointSession | undefined;

interface CheckpointData {
	binding: string;
	items: Record<string, unknown>[];
}

export interface NativeCheckpoint extends CheckpointData {
	originals: Message[];
}

function inputPart(value: unknown): boolean {
	if (!isRecord(value)) {
		return false;
	}
	if (value.type === "input_text") {
		return typeof value.text === "string" && Object.keys(value).length === 2;
	}
	return (
		value.type === "input_image" &&
		typeof value.image_url === "string" &&
		/^data:image\/[a-z0-9.+-]+;base64,/i.test(value.image_url) &&
		Object.keys(value).length === 2
	);
}

function userItem(value: unknown): value is Record<string, unknown> {
	return (
		isRecord(value) &&
		value.type === "message" &&
		value.role === "user" &&
		Array.isArray(value.content) &&
		value.content.length > 0 &&
		value.content.length <= MAX_ITEMS &&
		value.content.every(inputPart) &&
		Object.keys(value).length === 3
	);
}

function compactionItem(value: unknown): value is Record<string, unknown> {
	return (
		isRecord(value) &&
		value.type === "compaction" &&
		typeof value.encrypted_content === "string" &&
		value.encrypted_content.length > 0 &&
		(value.id === undefined || typeof value.id === "string") &&
		Object.keys(value).every(
			(key) => key === "type" || key === "encrypted_content" || key === "id",
		)
	);
}

function checkpointData(
	binding: unknown,
	items: unknown,
): CheckpointData | undefined {
	if (
		typeof binding !== "string" ||
		binding.length === 0 ||
		binding.length > 256 ||
		!Array.isArray(items) ||
		items.length === 0 ||
		items.length > MAX_ITEMS
	) {
		return undefined;
	}
	const retained = items.slice(0, -1);
	const compact: unknown = items.at(-1);
	return retained.every(userItem) && compactionItem(compact)
		? { binding, items: [...retained, compact] }
		: undefined;
}

export function checkpointBlocks(
	binding: string,
	items: Record<string, unknown>[],
): ContentBlock[] {
	const data = checkpointData(binding, items);
	if (data === undefined) {
		throw new Error("Invalid Codex native compaction checkpoint");
	}
	const text = FORMAT + JSON.stringify(data);
	if (text.length > MAX_CHARS) {
		throw new Error(
			"Codex native compaction checkpoint exceeds the size limit",
		);
	}
	// The host saves reasoning in rawOutput without copying it into the user checkpoint.
	return [
		{ type: "text", text: PLACEHOLDER },
		{ type: "reasoning", text },
	];
}

function compactionId(message: RequestMessage): string | undefined {
	if (message.role !== "user" || !("source" in message)) {
		return undefined;
	}
	const source: unknown = message.source;
	return isRecord(source) &&
		source.kind === "compact-checkpoint" &&
		typeof source.compactionId === "string"
		? source.compactionId
		: undefined;
}

export function isNativeCheckpoint(message: RequestMessage): boolean {
	return (
		compactionId(message) !== undefined &&
		message.content.some(
			(block) => block.type === "text" && block.text === PLACEHOLDER,
		)
	);
}

function parseCheckpoint(rawOutput: unknown): CheckpointData | undefined {
	if (!Array.isArray(rawOutput)) {
		return undefined;
	}
	const blocks = rawOutput.filter(
		(block: unknown) =>
			isRecord(block) &&
			block.type === "reasoning" &&
			typeof block.text === "string" &&
			block.text.startsWith(FORMAT),
	);
	const block: unknown = blocks[0];
	if (
		blocks.length !== 1 ||
		!isRecord(block) ||
		typeof block.text !== "string" ||
		block.text.length > MAX_CHARS
	) {
		return undefined;
	}
	try {
		const decoded: unknown = JSON.parse(block.text.slice(FORMAT.length));
		return isRecord(decoded)
			? checkpointData(decoded.binding, decoded.items)
			: undefined;
	} catch {
		return undefined;
	}
}

function hasType(
	event: unknown,
	type: string,
): event is { data: Record<string, unknown> } {
	return isRecord(event) && event.type === type && isRecord(event.data);
}

function linkedSummary(
	events: readonly SessionEvent[],
	replaced: SessionEvent,
	id: string,
) {
	const links = replaced.sourceEventSeqs;
	const summarySeq = links?.[1];
	const startSeq = links?.[0];
	const start: unknown = startSeq === undefined ? undefined : events[startSeq];
	if (
		links === undefined ||
		startSeq === undefined ||
		summarySeq !== replaced.seq - 1 ||
		!hasType(start, "compaction/start") ||
		start.data.compactionId !== id
	) {
		return undefined;
	}
	const summary: unknown = events[summarySeq];
	if (
		!hasType(summary, "compaction/summary") ||
		summary.data.compactionId !== id ||
		!Array.isArray(summary.data.shadowedSeqs) ||
		summary.data.shadowedSeqs.length !== links.length - 2 ||
		!summary.data.shadowedSeqs.every(
			(seq: unknown, index: number) => seq === links[index + 2],
		)
	) {
		return undefined;
	}
	return {
		data: parseCheckpoint(summary.data.rawOutput),
		sources: links.slice(2),
	};
}

export async function resolveCheckpoint(
	session: CheckpointSession,
	message: RequestMessage,
): Promise<NativeCheckpoint | undefined> {
	const id = compactionId(message);
	if (id === undefined || !("id" in message) || !isNativeCheckpoint(message)) {
		return undefined;
	}
	const events = await session.readEvents();
	const replaced = events.find(
		(event) =>
			event.type === "user/message" &&
			event.data.id === message.id &&
			isReplacementSurfaceEvent(event) &&
			compactionId(event.data) === id &&
			isNativeCheckpoint(event.data),
	);
	if (replaced === undefined) {
		return undefined;
	}
	const checkpoint = linkedSummary(events, replaced, id);
	if (checkpoint?.data === undefined || checkpoint.sources.length === 0) {
		return undefined;
	}
	const originals: Message[] = [];
	for (const seq of checkpoint.sources) {
		const event = events[seq];
		const original =
			event === undefined ? null : session.deriveEventMessage(event);
		if (original === null) {
			return undefined;
		}
		originals.push(original);
	}
	return { ...checkpoint.data, originals };
}

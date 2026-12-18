import { createHash } from "node:crypto";
import { isRecord } from "../../core/is-record.js";

type Item = Record<string, unknown>;
export type RequestBody = Item & { input: Item[] };

export interface Continuation {
	id: string;
	shape: string;
	prefix: string[];
}

function digest(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("base64url");
}

function requestShape(body: RequestBody): string {
	const { input: _input, ...shape } = body;
	return digest(shape);
}

function replayItem(item: unknown): Item | undefined {
	if (!isRecord(item)) {
		return undefined;
	}
	if (
		item.type === "message" &&
		item.role === "assistant" &&
		Array.isArray(item.content)
	) {
		const content = item.content.flatMap((part: unknown) =>
			isRecord(part) &&
			part.type === "output_text" &&
			typeof part.text === "string"
				? [{ type: "output_text", text: part.text }]
				: [],
		);
		if (content.length > 0 && content.length === item.content.length) {
			return { type: "message", role: "assistant", content };
		}
	}
	if (
		item.type === "function_call" &&
		typeof item.call_id === "string" &&
		typeof item.name === "string" &&
		typeof item.arguments === "string"
	) {
		return {
			type: "function_call",
			call_id: item.call_id,
			name: item.name,
			arguments: item.arguments,
		};
	}
	if (item.type === "reasoning" && typeof item.encrypted_content === "string") {
		return {
			type: "reasoning",
			...(typeof item.id === "string" ? { id: item.id } : {}),
			...(Array.isArray(item.summary) ? { summary: item.summary } : {}),
			...(typeof item.status === "string" ? { status: item.status } : {}),
			encrypted_content: item.encrypted_content,
		};
	}
	return undefined;
}

export function continuationFrom(
	body: RequestBody,
	response: unknown,
): Continuation | undefined {
	if (
		!isRecord(response) ||
		typeof response.id !== "string" ||
		response.id.length === 0 ||
		(response.status !== undefined && response.status !== "completed") ||
		!Array.isArray(response.output) ||
		response.output.length === 0 ||
		body.input.length + response.output.length > 8192
	) {
		return undefined;
	}
	const output: Item[] = [];
	for (const raw of response.output) {
		const item = replayItem(raw);
		if (item === undefined) {
			return undefined;
		}
		output.push(item);
	}
	return {
		id: response.id,
		shape: requestShape(body),
		prefix: [...body.input, ...output].map(digest),
	};
}

export function deltaFrom(
	body: RequestBody,
	previous: Continuation | undefined,
): RequestBody {
	if (
		previous === undefined ||
		body.input.length <= previous.prefix.length ||
		requestShape(body) !== previous.shape ||
		!previous.prefix.every((hash, index) => hash === digest(body.input[index]))
	) {
		return body;
	}
	return {
		...body,
		previous_response_id: previous.id,
		input: body.input.slice(previous.prefix.length),
	};
}

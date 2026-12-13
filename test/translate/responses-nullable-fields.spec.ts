import assert from "node:assert/strict";
import { test } from "node:test";
import { isResponsesStreamEvent } from "../../src/translate/openai/responses-events.js";
import { streamResponses } from "../../src/translate/openai/responses-stream.js";
import { noop } from "../support/noop.js";

const bodyOf = (events: readonly unknown[]): ReadableStream<Uint8Array> => {
	const text = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
	return new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(text));
			controller.close();
		},
	});
};

const created = {
	type: "response.created",
	sequence_number: 0,
	safety_buffering: false,
	response: {
		input_transformations: [],
		id: "resp_1",
		object: "response",
		status: "in_progress",
		error: null,
		incomplete_details: null,
		instructions: null,
		max_output_tokens: null,
		output: [],
		previous_response_id: null,
		reasoning: { effort: "medium", summary: null },
		usage: null,
		user: null,
	},
};

void test("a Codex response.created carrying null fields is accepted", () => {
	assert.equal(isResponsesStreamEvent(created), true);
});

void test("null stands in for an absent optional field", () => {
	const variants: unknown[] = [
		{ ...created, response: { ...created.response, status: null } },
		{ ...created, response: { ...created.response, output: null } },
		{
			type: "response.output_item.added",
			output_index: 0,
			item: { type: "message", id: "m1", status: null, content: null },
		},
		{ type: "response.output_item.added", item: null },
		{ type: "response.output_text.delta", item_id: "m1", delta: null },
		{ type: "response.completed", response: null },
	];
	for (const variant of variants) {
		assert.equal(
			isResponsesStreamEvent(variant),
			true,
			JSON.stringify(variant),
		);
	}
});

void test("a wrongly typed field is still rejected", () => {
	assert.equal(
		isResponsesStreamEvent({ type: "response.output_text.delta", delta: 5 }),
		false,
	);
	assert.equal(
		isResponsesStreamEvent({
			type: "response.completed",
			response: { usage: { input_tokens: "1", output_tokens: 2 } },
		}),
		false,
	);
});

void test("a stream opened by a null-carrying response.created completes with usage", async () => {
	const chunks = [];
	for await (const chunk of streamResponses(
		bodyOf([
			created,
			{
				type: "response.output_item.added",
				output_index: 0,
				item: { type: "message", id: "m1", status: "in_progress", content: [] },
			},
			{
				type: "response.output_text.delta",
				item_id: "m1",
				output_index: 0,
				content_index: 0,
				delta: "hi",
			},
			{
				type: "response.completed",
				response: {
					status: "completed",
					output: [],
					usage: { input_tokens: 3, output_tokens: 2 },
				},
			},
		]),
		noop,
	)) {
		chunks.push(chunk);
	}
	assert.ok(chunks.some((chunk) => chunk.type === "usage"));
	assert.ok(chunks.some((chunk) => chunk.type === "finish"));
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { streamResponses } from "../../src/translate/openai/responses-stream.js";
import { parseSse } from "../../src/translate/sse.js";
import { noop } from "../support/noop.js";

void test("Responses reports activity for each SSE chunk and comment before yielding", async () => {
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			const encoder = new TextEncoder();
			controller.enqueue(encoder.encode(": keep-alive\n"));
			controller.enqueue(
				encoder.encode('data: {"type":"response.completed","response":{}}\n\n'),
			);
			controller.close();
		},
	});
	const timeline: string[] = [];
	for await (const chunk of streamResponses(body, () => {
		timeline.push("activity");
	})) {
		timeline.push(chunk.type);
	}
	assert.deepEqual(timeline, ["activity", "activity", "activity", "finish"]);
});

for (const stop of [
	"consumer-return",
	"provider-finish",
	"malformed",
] as const) {
	void test(`SSE ${stop} cancels the unread response body`, async () => {
		let cancelled = 0;
		const frames = {
			"provider-finish":
				'data: {"type":"response.completed","response":{}}\n\n',
			malformed: "data: invalid-json\n\n",
			"consumer-return": "data: first\n\n",
		} as const;
		const frame = frames[stop];
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(frame));
			},
			cancel() {
				cancelled++;
			},
		});
		if (stop === "consumer-return") {
			const iterator = parseSse(body, noop);
			await iterator.next();
			await iterator.return(undefined);
		} else if (stop === "malformed") {
			await assert.rejects(async () => {
				for await (const _ of streamResponses(body, noop)) {
					/* drain */
				}
			}, /malformed SSE/);
		} else {
			for await (const _ of streamResponses(body, noop)) {
				/* drain */
			}
		}
		assert.equal(cancelled, 1);
		assert.equal(body.locked, false);
	});
}

void test("SSE cleanup never masks the original decode failure", async () => {
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode("data: bad-json\n\n"));
		},
		cancel() {
			throw new Error("cleanup failed");
		},
	});
	await assert.rejects(async () => {
		for await (const _ of streamResponses(body, noop)) {
			/* drain */
		}
	}, /malformed SSE/);
	assert.equal(body.locked, false);
});

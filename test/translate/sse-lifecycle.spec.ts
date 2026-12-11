import assert from "node:assert/strict";
import { test } from "node:test";
import { streamResponses } from "../../src/translate/openai/responses-stream.js";
import { parseSse } from "../../src/translate/sse.js";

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
			const iterator = parseSse(body);
			await iterator.next();
			await iterator.return(undefined);
		} else if (stop === "malformed") {
			await assert.rejects(async () => {
				for await (const _ of streamResponses(body)) {
					/* drain */
				}
			}, /malformed SSE/);
		} else {
			for await (const _ of streamResponses(body)) {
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
		for await (const _ of streamResponses(body)) {
			/* drain */
		}
	}, /malformed SSE/);
	assert.equal(body.locked, false);
});

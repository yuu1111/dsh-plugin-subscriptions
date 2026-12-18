import assert from "node:assert/strict";
import { test } from "node:test";
import { MessageEvent, WebSocket } from "undici";
import { CODEX_WEBSOCKET_UNCERTAIN } from "../../../src/providers/codex/errors.js";
import { CodexWebSocketTransport } from "../../../src/providers/codex/websocket.js";
import { toResponsesInput } from "../../../src/translate/openai/responses.js";
import { streamResponses } from "../../../src/translate/openai/responses-stream.js";

class FixtureSocket extends EventTarget {
	readyState: number = WebSocket.CONNECTING;
	readonly sent = Promise.withResolvers<unknown>();
	readonly frames: unknown[] = [];
	send(data: string) {
		const frame: unknown = JSON.parse(data);
		this.frames.push(frame);
		this.sent.resolve(frame);
	}
	close() {
		this.readyState = WebSocket.CLOSED;
		this.dispatchEvent(new Event("close"));
	}
	open() {
		this.readyState = WebSocket.OPEN;
		this.dispatchEvent(new Event("open"));
	}
	event(event: Record<string, unknown>) {
		this.dispatchEvent(
			new MessageEvent("message", { data: JSON.stringify(event) }),
		);
	}
}

const user = (value: string) => ({
	role: "user" as const,
	content: [{ type: "text" as const, text: value }],
});
const initial = user("first");
const next = user("next");
function request(
	messages: Parameters<typeof toResponsesInput>[0],
	identity = "session-a",
	signal = new AbortController().signal,
) {
	const body = {
		model: "synthetic",
		store: false,
		stream: true,
		...toResponsesInput(messages, "test"),
	};
	return {
		identity,
		headers: { authorization: "Bearer fixture", "session-id": identity },
		body,
		signal,
	};
}

function complete(socket: FixtureSocket, id = "response-1") {
	const item = {
		type: "message",
		id: "message-1",
		role: "assistant",
		status: "completed",
		content: [{ type: "output_text", text: "reply", annotations: [] }],
	};
	socket.event({ type: "response.output_item.done", item });
	socket.event({
		type: "response.done",
		response: { id, status: "completed", output: [item] },
	});
}

function fixture() {
	const sockets: FixtureSocket[] = [];
	const transport = new CodexWebSocketTransport((_url, headers) => {
		assert.equal(headers["openai-beta"], "responses_websockets=2026-02-06");
		assert.equal(headers["x-client-request-id"], headers["session-id"]);
		const socket = new FixtureSocket();
		sockets.push(socket);
		return socket;
	});
	return { transport, sockets };
}

async function completed(
	transport: CodexWebSocketTransport,
	stream: ReadableStream<Uint8Array> | undefined,
) {
	assert.ok(stream);
	const output = await Array.fromAsync(
		streamResponses(stream, () => undefined),
	);
	const finish = output.at(-1);
	assert.deepEqual(finish, { type: "finish", reason: { kind: "stop" } });
	transport.release(stream, true);
	const content = output.flatMap((chunk) =>
		chunk.type === "block-end" ? [chunk.block] : [],
	);
	assert.deepEqual(content, [{ type: "text", text: "reply" }]);
	return { role: "assistant" as const, content };
}

void test("continues only a translated exact history extension on its own idle socket", {
	timeout: 2000,
}, async (t) => {
	const { transport, sockets } = fixture();
	t.after(() => transport.close());
	const first = request([initial]);
	const opening = transport.open(first);
	const socket = sockets[0];
	assert.ok(socket);
	assert.equal(await transport.open(first), undefined);
	socket.open();
	assert.deepEqual(await socket.sent.promise, {
		...first.body,
		type: "response.create",
	});
	complete(socket);
	const assistant = await completed(transport, await opening);
	const follow = request([initial, assistant, next]);
	const continuing = transport.open(follow);
	await Promise.resolve();
	assert.deepEqual(socket.frames[1], {
		...follow.body,
		type: "response.create",
		previous_response_id: "response-1",
		input: toResponsesInput([next], undefined).input,
	});
	complete(socket, "response-2");
	await completed(transport, await continuing);
	const edited = request([
		user("edited"),
		assistant,
		next,
		assistant,
		user("third"),
	]);
	const afterEdit = transport.open(edited);
	await Promise.resolve();
	assert.deepEqual(socket.frames[2], {
		...edited.body,
		type: "response.create",
	});
	complete(socket, "response-3");
	await completed(transport, await afterEdit);
	const other = request(
		[
			user("edited"),
			assistant,
			next,
			assistant,
			user("third"),
			assistant,
			user("fourth"),
		],
		"session-b",
	);
	const second = transport.open(other);
	const secondSocket = sockets[1];
	assert.ok(secondSocket);
	secondSocket.open();
	assert.deepEqual(await secondSocket.sent.promise, {
		...other.body,
		type: "response.create",
	});
	complete(secondSocket);
	await completed(transport, await second);
});

void test("falls back before send and after explicit rejection, but not after aborting a sent request", {
	timeout: 2000,
}, async (t) => {
	const { transport, sockets } = fixture();
	t.after(() => transport.close());
	const normal = request([initial]);
	const first = transport.open(normal);
	sockets[0]?.close();
	assert.equal(await first, undefined);
	assert.deepEqual(sockets[0]?.frames, []);
	const second = transport.open(normal);
	const rejected = sockets[1];
	assert.ok(rejected);
	rejected.open();
	await rejected.sent.promise;
	rejected.event({
		type: "error",
		error: { code: "websocket_connection_limit_reached" },
	});
	assert.equal(await second, undefined);
	const controller = new AbortController();
	const third = transport.open(
		request([initial], "session-a", controller.signal),
	);
	const uncertain = sockets[2];
	assert.ok(uncertain);
	uncertain.open();
	await uncertain.sent.promise;
	controller.abort();
	await assert.rejects(third, { code: CODEX_WEBSOCKET_UNCERTAIN });
	assert.equal(uncertain.readyState, WebSocket.CLOSED);
});

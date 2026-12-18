import { createHash } from "node:crypto";
import { LlmError } from "@deepseek-ai/dsh-llm";
import { WebSocket } from "undici";
import { isRecord } from "../../core/is-record.js";
import { isResponsesStreamEvent } from "../../translate/openai/responses-events.js";
import { CODEX_API_URL } from "./constants.js";
import { CODEX_WEBSOCKET_UNCERTAIN } from "./errors.js";
import {
	type Continuation,
	continuationFrom,
	deltaFrom,
	type RequestBody,
} from "./websocket-continuation.js";

type Socket = Pick<
	InstanceType<typeof WebSocket>,
	"readyState" | "send" | "close" | "addEventListener" | "removeEventListener"
>;
type Stream = ReadableStream<Uint8Array>;
type Connect = (url: string, headers: Record<string, string>) => Socket;
type Entry = {
	socket: Socket;
	key: string;
	created: number;
	timer?: NodeJS.Timeout;
	continuation?: Continuation;
	busy: boolean;
};
type OpenRequest = {
	identity: string;
	headers: Record<string, string>;
	body: RequestBody;
	signal: AbortSignal;
};
const URL = CODEX_API_URL.replace(/^https:/, "wss:");
const MAX_QUEUE = 32 * 1024 * 1024;
const encoder = new TextEncoder();

function waitOpen(socket: Socket, signal: AbortSignal): Promise<boolean> {
	if (signal.aborted || socket.readyState !== WebSocket.CONNECTING) {
		return Promise.resolve(
			!signal.aborted && socket.readyState === WebSocket.OPEN,
		);
	}
	return new Promise((resolve) => {
		const timer = setTimeout(failed, 3000).unref();
		function settle(ok: boolean) {
			clearTimeout(timer);
			socket.removeEventListener("open", opened);
			socket.removeEventListener("error", failed);
			socket.removeEventListener("close", failed);
			signal.removeEventListener("abort", failed);
			resolve(ok);
		}
		function opened() {
			settle(true);
		}
		function failed() {
			settle(false);
		}
		socket.addEventListener("open", opened);
		socket.addEventListener("error", failed);
		socket.addEventListener("close", failed);
		signal.addEventListener("abort", failed, { once: true });
	});
}

function normalizedEvent(
	raw: Record<string, unknown>,
): Record<string, unknown> {
	if (raw.type !== "response.done" && raw.type !== "response.completed") {
		return raw;
	}
	if (!isRecord(raw.response)) {
		throw new Error("Missing terminal response");
	}
	const { status } = raw.response;
	let type = "response.completed";
	if (status === "failed") {
		type = "response.failed";
	}
	if (status === "incomplete") {
		type = "response.incomplete";
	}
	return { ...raw, type };
}

class Exchange {
	readonly stream: Stream;
	readonly ready = Promise.withResolvers<Stream | undefined>();
	continuation: Continuation | undefined;
	terminal = false;
	private controller!: ReadableStreamDefaultController<Uint8Array>;
	private stopped = false;
	private published = false;
	private delta = false;

	constructor(
		private readonly socket: Socket,
		private readonly options: OpenRequest,
		private readonly discard: () => void,
	) {
		this.stream = new ReadableStream<Uint8Array>(
			{
				start: (controller) => {
					this.controller = controller;
				},
				cancel: discard,
			},
			new ByteLengthQueuingStrategy({ highWaterMark: MAX_QUEUE }),
		);
	}

	get reusable(): boolean {
		return this.terminal && !this.options.signal.aborted;
	}

	send(body: RequestBody) {
		const frame = JSON.stringify({ ...body, type: "response.create" });
		this.delta = body.previous_response_id !== undefined;
		this.options.signal.throwIfAborted();
		if (this.socket.readyState !== WebSocket.OPEN) {
			this.fallback();
			return;
		}
		this.socket.addEventListener("message", this.receive);
		this.socket.addEventListener("error", this.disconnected);
		this.socket.addEventListener("close", this.disconnected);
		this.options.signal.addEventListener("abort", this.aborted, { once: true });
		try {
			this.socket.send(frame);
		} catch {
			this.disconnected();
		}
	}

	dispose() {
		if (!this.stopped) {
			this.fail("Codex WebSocket request cancelled before completion");
		}
	}

	private stop() {
		this.stopped = true;
		this.socket.removeEventListener("message", this.receive);
		this.socket.removeEventListener("error", this.disconnected);
		this.socket.removeEventListener("close", this.disconnected);
		this.options.signal.removeEventListener("abort", this.aborted);
	}

	private fail(message: string) {
		this.stop();
		const failure = LlmError.fromFailure({
			code: CODEX_WEBSOCKET_UNCERTAIN,
			message,
		});
		this.controller.error(failure);
		this.ready.reject(failure);
		this.discard();
	}

	private fallback() {
		this.stop();
		this.controller.close();
		this.ready.resolve(undefined);
		this.discard();
	}

	private disconnected = () =>
		this.fail("Codex WebSocket disconnected before request completion");
	private aborted = () =>
		this.fail("Codex WebSocket request aborted after send");

	private receive = ({ data }: { data: unknown }) => {
		try {
			if (typeof data !== "string" || data.length > MAX_QUEUE) {
				throw new Error("Invalid frame");
			}
			const raw: unknown = JSON.parse(data);
			if (!isRecord(raw)) {
				throw new Error("Invalid event");
			}
			this.handle(raw);
		} catch {
			if (!this.stopped) {
				this.fail("Codex WebSocket returned an invalid or oversized event");
			}
		}
	};

	private handle(raw: Record<string, unknown>) {
		if (raw.type === "codex.rate_limits") {
			return;
		}
		const error = isRecord(raw.error) ? raw.error : raw;
		if (
			!this.published &&
			raw.type === "error" &&
			(error.code === "websocket_connection_limit_reached" ||
				(this.delta && error.code === "previous_response_not_found"))
		) {
			this.fallback();
			return;
		}
		const event = normalizedEvent(raw);
		if (!isResponsesStreamEvent(event)) {
			throw new Error("Invalid event");
		}
		if (event.type === "response.completed") {
			this.continuation = continuationFrom(this.options.body, raw.response);
		}
		const bytes = encoder.encode(`data: ${JSON.stringify(event)}\n\n`);
		if ((this.controller.desiredSize ?? 0) < bytes.byteLength) {
			throw new Error("Response queue overflow");
		}
		this.controller.enqueue(bytes);
		if (!this.published) {
			this.published = true;
			this.ready.resolve(this.stream);
		}
		if (
			[
				"response.completed",
				"response.failed",
				"response.incomplete",
				"error",
			].includes(event.type)
		) {
			this.terminal = true;
			this.stop();
			this.controller.close();
		}
	}
}

export class CodexWebSocketTransport {
	private readonly entries = new Map<string, Entry>();
	private readonly active = new Map<
		Stream,
		{ entry: Entry; exchange: Exchange }
	>();
	private closed = false;

	constructor(
		private readonly connect: Connect = (url, headers) =>
			new WebSocket(url, { headers }),
	) {}

	async open(options: OpenRequest): Promise<Stream | undefined> {
		options.signal.throwIfAborted();
		if (this.closed || options.body.previous_response_id !== undefined) {
			return undefined;
		}
		const headers = Object.fromEntries(new Headers(options.headers));
		delete headers.accept;
		delete headers["content-type"];
		headers["openai-beta"] = "responses_websockets=2026-02-06";
		if (headers["session-id"] !== undefined) {
			headers["x-client-request-id"] = headers["session-id"];
		}
		const key = createHash("sha256")
			.update(JSON.stringify([options.identity, options.body.model, headers]))
			.digest("base64url");
		const entry = this.acquire(key, headers);
		if (entry === undefined) {
			return undefined;
		}
		if (
			!(await waitOpen(entry.socket, options.signal)) ||
			this.closed ||
			options.signal.aborted
		) {
			this.drop(entry);
			options.signal.throwIfAborted();
			return undefined;
		}
		try {
			const wire = deltaFrom(options.body, entry.continuation);
			const exchange = new Exchange(entry.socket, options, () =>
				this.release(exchange.stream, false),
			);
			this.active.set(exchange.stream, { entry, exchange });
			try {
				exchange.send(wire);
			} catch (error) {
				this.active.delete(exchange.stream);
				throw error;
			}
			return exchange.ready.promise;
		} catch (error) {
			this.drop(entry);
			throw error;
		}
	}

	release(stream: Stream, success: boolean) {
		const active = this.active.get(stream);
		if (active === undefined) {
			return;
		}
		this.active.delete(stream);
		const { entry, exchange } = active;
		if (
			!success ||
			!exchange.reusable ||
			this.closed ||
			entry.socket.readyState !== WebSocket.OPEN
		) {
			exchange.dispose();
			this.drop(entry);
			return;
		}
		if (exchange.continuation === undefined) {
			delete entry.continuation;
		} else {
			entry.continuation = exchange.continuation;
		}
		entry.busy = false;
		entry.timer = setTimeout(() => this.drop(entry), 5 * 60_000).unref();
	}

	close() {
		this.closed = true;
		for (const stream of this.active.keys()) {
			this.release(stream, false);
		}
		for (const entry of this.entries.values()) {
			this.drop(entry);
		}
	}

	private acquire(
		key: string,
		headers: Record<string, string>,
	): Entry | undefined {
		const existing = this.entries.get(key);
		if (existing?.busy) {
			return undefined;
		}
		if (existing !== undefined) {
			if (
				existing.socket.readyState === WebSocket.OPEN &&
				Date.now() - existing.created < 45 * 60_000
			) {
				clearTimeout(existing.timer);
				existing.busy = true;
				return existing;
			}
			this.drop(existing);
		}
		if (this.entries.size >= 16) {
			const idle = [...this.entries.values()].find((entry) => !entry.busy);
			if (idle === undefined) {
				return undefined;
			}
			this.drop(idle);
		}
		let socket: Socket;
		try {
			socket = this.connect(URL, headers);
		} catch {
			return undefined;
		}
		const entry = { socket, key, created: Date.now(), busy: true };
		this.entries.set(key, entry);
		socket.addEventListener("close", () => this.forget(entry), { once: true });
		return entry;
	}

	private forget(entry: Entry) {
		clearTimeout(entry.timer);
		if (this.entries.get(entry.key) === entry) {
			this.entries.delete(entry.key);
		}
	}

	private drop(entry: Entry) {
		this.forget(entry);
		entry.socket.close();
	}
}

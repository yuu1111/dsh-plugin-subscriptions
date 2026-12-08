/**
 * Fake host `connection` service for the RPC specs. The node half mounts its
 * endpoints as exact POST Fetch routes under `/api`
 * (`/api/subscriptions-auth.<endpoint>`); this fake records those routes and
 * exposes a ConnectionRpcHandler-shaped caller that drives them the way the
 * browser does — `client-request` envelope in, `server-response` envelope
 * out — so the specs keep asserting on plain RpcResult values.
 */

import type { SubscriptionsRpcHandler as ConnectionRpcHandler } from "../../src/auth/rpc.js";
import type { RpcResult } from "../../src/core/compat.js";
import { isRecord } from "../../src/core/is-record.js";

interface FakeRoute {
	path: string;
	methods: readonly string[];
	fetch: (request: Request) => Promise<Response>;
}

/**
 * プラグインに渡す偽の接続とそのテスト用操作
 */
export interface FakeConnection {
	// Value to `ctx.provide('connection', ...)`.
	connection: {
		fetch: { register: (route: FakeRoute) => () => Promise<void> };
	};
	// Whether the plugin registered at least one `subscriptions-auth` route.
	registered: () => boolean;
	// Call one endpoint through its registered route and unwrap the RPC result.
	handler: ConnectionRpcHandler;
}

function parseRpcResult(value: unknown): RpcResult<unknown> {
	if (!isRecord(value)) {
		throw new Error("invalid rpc result");
	}
	if (value.ok === true) {
		return { ok: true, value: value.value };
	}
	const { error } = value;
	if (
		value.ok !== false ||
		!isRecord(error) ||
		typeof error.code !== "string" ||
		typeof error.message !== "string" ||
		typeof error.details !== "object" ||
		error.details === null
	) {
		throw new Error("invalid rpc result");
	}
	return {
		ok: false,
		error: { code: error.code, message: error.message, details: error.details },
	};
}

/**
 * Build a fresh fake connection; one per mounted plugin.
 *
 * @returns 偽の接続
 */
export function createFakeConnection(): FakeConnection {
	const routes = new Map<string, FakeRoute>();
	const connection = {
		fetch: {
			register: (route: FakeRoute) => {
				if (routes.has(route.path)) {
					throw new Error(`duplicate fake route ${route.path}`);
				}
				routes.set(route.path, route);
				return async () => {
					routes.delete(route.path);
				};
			},
		},
	};
	const handler: ConnectionRpcHandler = async (endpoint, payload, signal) => {
		const method = `subscriptions-auth.${endpoint}`;
		const path = `/api/${method}`;
		const route = routes.get(path);
		if (route === undefined) {
			throw new Error(`no route registered for ${path}`);
		}
		if (!route.methods.includes("POST")) {
			throw new Error(`${path} does not accept POST`);
		}
		const request = new Request(`http://127.0.0.1${path}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				type: "client-request",
				rpcId: "rpc-1",
				method,
				payload,
			}),
			signal,
		});
		const response = await route.fetch(request);
		if (!response.ok) {
			throw new Error(`HTTP ${response.status}: ${await response.text()}`);
		}
		const body: unknown = await response.json();
		if (
			!isRecord(body) ||
			body.type !== "server-response" ||
			body.rpcId !== "rpc-1"
		) {
			throw new Error("invalid server-response envelope");
		}
		return parseRpcResult(body.result);
	};
	return {
		connection,
		registered: () =>
			[...routes.keys()].some((path) =>
				path.startsWith("/api/subscriptions-auth."),
			),
		handler,
	};
}

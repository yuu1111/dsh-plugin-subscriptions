import type { RpcResult } from "../core/compat.js";
import { isRecord } from "../core/is-record.js";
import {
	SUBSCRIPTIONS_AUTH_PREFIX,
	type SubscriptionsRpcHandler,
} from "./rpc-types.js";

/**
 * Structural face of `connection.fetch.register` shared by both dsh lines.
 * The 0.1.2-alpha typings list only `GET`/`HEAD` methods and no
 * `requestBody`, while the 0.1.5 line adds `POST` plus the body mode; the
 * runtime on both lines dispatches any declared method to the exact route,
 * so the route is typed here rather than against either line's declaration.
 */
export interface FetchRouteCompat {
	readonly path: string;
	readonly methods: readonly ("GET" | "HEAD" | "POST")[];
	// Buffered: the bridge aggregates the JSON body before `fetch` runs (0.1.5+; ignored earlier).
	readonly requestBody: "buffered";
	readonly fetch: (request: Request) => Promise<Response>;
}

/**
 * `connection.fetch.register` の呼び出し形
 */
export type FetchRegisterCompat = (
	route: FetchRouteCompat,
) => () => Promise<void>;

/** Connection `client-request` envelope, as the browser rpc caller sends it. */
interface ClientRequestEnvelope {
	type: "client-request";
	rpcId: string;
	method: string;
	payload: unknown;
}

function readEnvelope(body: unknown): ClientRequestEnvelope | undefined {
	if (!isRecord(body)) {
		return undefined;
	}
	if (
		body.type !== "client-request" ||
		typeof body.rpcId !== "string" ||
		typeof body.method !== "string"
	) {
		return undefined;
	}
	return {
		type: "client-request",
		rpcId: body.rpcId,
		method: body.method,
		payload: body.payload,
	};
}

function serverResponse(rpcId: string, result: RpcResult<unknown>): Response {
	return Response.json({ type: "server-response", rpcId, result });
}

/**
 * Wrap one endpoint's RPC handler as an exact Fetch route: decode the
 * `client-request` envelope the browser rpc caller posts, run the handler,
 * and answer with the matching `server-response` envelope — the same wire
 * contract the dedicated-channel bridge used to apply, reproduced here so
 * `rpc.call('/api', 'subscriptions-auth.<endpoint>', payload)` keeps working
 * unchanged on the browser side.
 *
 * @param endpoint - エンドポイント名
 * @param handler - エンドポイントのハンドラー
 * @returns 登録するルート
 */
export function fetchRouteFor(
	endpoint: string,
	handler: SubscriptionsRpcHandler,
): FetchRouteCompat {
	const method = `${SUBSCRIPTIONS_AUTH_PREFIX}${endpoint}`;
	return {
		path: `/api/${method}`,
		methods: ["POST"],
		requestBody: "buffered",
		fetch: async (request) => {
			if (
				request.headers
					.get("content-type")
					?.split(";", 1)[0]
					?.trim()
					.toLowerCase() !== "application/json"
			) {
				return new Response("content type must be application/json", {
					status: 415,
				});
			}
			let body: unknown;
			try {
				body = await request.json();
			} catch {
				return new Response("body is not JSON", { status: 400 });
			}
			const envelope = readEnvelope(body);
			if (envelope === undefined) {
				const rawId = (body as Record<string, unknown> | null)?.rpcId;
				return serverResponse(
					typeof rawId === "string" ? rawId : "invalid-request",
					{
						ok: false,
						error: {
							code: "gateway/bad-request",
							message: "invalid client-request message",
							details: { issues: [] },
						},
					},
				);
			}
			if (envelope.method !== method) {
				return serverResponse(envelope.rpcId, {
					ok: false,
					error: {
						code: "gateway/bad-request",
						message: `method ${JSON.stringify(envelope.method)} does not match endpoint ${JSON.stringify(method)}`,
						details: { issues: [] },
					},
				});
			}
			return serverResponse(
				envelope.rpcId,
				await handler(endpoint, envelope.payload, request.signal),
			);
		},
	};
}

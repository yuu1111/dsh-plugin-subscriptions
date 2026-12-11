import type { RpcResult } from "../core/compat.js";
import { isRecord } from "../core/is-record.js";
import {
	SUBSCRIPTIONS_AUTH_PREFIX,
	type SubscriptionsRpcHandler,
} from "./rpc-types.js";

/**
 * dsh の両系列で使える `connection.fetch.register` の構造的な型
 *
 * 0.1.2-alpha の型定義には `GET`/`HEAD` のみがあり、`requestBody` はない
 *
 * 0.1.5 系列では `POST` とリクエストボディーのモードが加わる
 * 両系列とも実行時には、宣言したどの HTTP メソッドも完全一致ルートにディスパッチされる
 *
 * そのため、どちらかの系列の型定義に依存せず、ここでルートの型を定義する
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

/** ブラウザー側の RPC 呼び出し元が送信する Connection の `client-request` エンベロープ */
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
 * エンドポイントの RPC ハンドラーを完全一致の Fetch ルートで包む
 *
 * ブラウザー側の RPC 呼び出し元が POST した `client-request` エンベロープをデコードし、ハンドラーを実行して、対応する `server-response` エンベロープを返す
 * 以前の専用チャネルのブリッジと同じ通信仕様をここで再現するため、ブラウザー側の `rpc.call('/api', 'subscriptions-auth.<endpoint>', payload)` は変更せずに使える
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

import type {
	ConnectionHandle,
	RpcResult,
} from "@deepseek-ai/dsh-api-remotes/client";
import type { ProviderStatus, ProviderUsage } from "../types.js";
import { failUsage, publishUsage, retainUsageAccounts } from "./usage-cache.js";

/**
 * Node 側では、すべてのエンドポイントを共有の `/api` チャネルに完全一致の POST ルート
 * （`/api/subscriptions-auth.<endpoint>`）として登録する
 *
 * ブラウザーからは `/api` チャネルに
 * プレフィックス付きのエンドポイント名を渡して呼び出す
 *
 * 専用チャネルは使わない
 * dsh 0.1.5 以降、プラグインから `rpc.handle` で専用チャネルを登録できないため（`src/auth/rpc.ts` を参照）
 */
const SUBSCRIPTIONS_AUTH_CHANNEL = "/api";
const SUBSCRIPTIONS_AUTH_PREFIX = "subscriptions-auth.";

/**
 * `subscriptions-auth` のエンドポイントが返す処理エラー（エラー応答のメッセージ）
 */
export class SubscriptionsAuthError extends Error {}

/**
 * `subscriptions-auth` のエンドポイントを 1 つ呼び出し、処理結果から成功値を取り出す
 * 設定セクション、入力欄の速度切り替え、使用量バッジ、画像・動画のツールビューで共用する
 *
 * @param rpc - 接続の RPC 呼び出し口
 * @param endpoint - エンドポイント名（`status`, `usage`, `image`, ...）
 * @param payload - エンドポイントで定義されたリクエストのペイロード
 * @returns 成功時の値
 *   呼び出し元がエンドポイントの型にキャストする
 * @typeParam T - エンドポイントが返す成功値の型
 */
export async function callSubscriptionsAuth<T>(
	rpc: ConnectionHandle["rpc"],
	endpoint: string,
	payload: unknown,
): Promise<T> {
	const request = payload as
		| { provider?: string; account?: string }
		| undefined;
	const usageKey =
		endpoint === "usage" && request?.provider && request.account
			? `${request.provider}:${request.account}`
			: undefined;
	let result: RpcResult<unknown>;
	try {
		result = await rpc.call(
			SUBSCRIPTIONS_AUTH_CHANNEL,
			`${SUBSCRIPTIONS_AUTH_PREFIX}${endpoint}`,
			payload,
		);
	} catch (error) {
		if (usageKey) {
			failUsage(rpc, usageKey);
		}
		// The transport rejected rather than answering; surface the same way.
		throw new SubscriptionsAuthError(
			error instanceof Error ? error.message : String(error),
			{ cause: error },
		);
	}
	if (!result.ok) {
		if (usageKey) {
			failUsage(rpc, usageKey);
		}
		throw new SubscriptionsAuthError(result.error.message);
	}
	let value = result.value;
	if (usageKey) {
		// The server may return cached usage even for force=true. Keep receipt
		// time separate; never manufacture fetchedAt or reset server freshness.
		value = { ...(value as ProviderUsage), receivedAt: Date.now() };
		publishUsage(rpc, usageKey, value as ProviderUsage);
	}
	if (endpoint === "status") {
		const status = result.value as {
			providers: Record<string, ProviderStatus>;
		};
		retainUsageAccounts(
			rpc,
			new Set(
				Object.entries(status.providers).flatMap(([provider, state]) =>
					state.accounts.map((account) => `${provider}:${account.key}`),
				),
			),
		);
	}
	return value as T;
}

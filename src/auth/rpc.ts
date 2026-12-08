import type { Context } from "@deepseek-ai/cordis";
import type { HostConnectionHandle } from "@deepseek-ai/dsh-client-connection";
import type { RpcResult } from "../core/compat.js";
import { PROVIDER_IDS } from "../core/provider-id.js";
import { UsageUnavailable } from "../usage/service.js";
import {
	type UsageHistoryController,
	UsageQueryRejected,
} from "../usage/usage-rpc.js";
import { BadRequest, Unsupported } from "./rpc-errors.js";
import { type FetchRegisterCompat, fetchRouteFor } from "./rpc-fetch.js";
import {
	readAccountUsage,
	readClearUsage,
	readField,
	readForce,
	readImageRef,
	readLoginMethod,
	readModelDefaultInput,
	readOptionalModel,
	readProvider,
	readProxyInput,
	readProxyTestPayload,
	readSessionId,
	readSpeedTier,
	readString,
	readUsageDashboard,
	readVideoName,
} from "./rpc-payload.js";
import {
	type AuthController,
	type ModelDefaultsController,
	type ProviderSettingsController,
	type ProviderStatus,
	type ProxyConfigController,
	type SpeedController,
	SUBSCRIPTIONS_AUTH_ENDPOINTS,
	SUBSCRIPTIONS_AUTH_PREFIX,
	type SubscriptionsRpcHandler,
} from "./rpc-types.js";

function ok(value: unknown): RpcResult<unknown> {
	return { ok: true, value };
}

function failure(error: unknown): RpcResult<unknown> {
	const message = error instanceof Error ? error.message : String(error);
	if (error instanceof BadRequest || error instanceof UsageQueryRejected) {
		return {
			ok: false,
			error: { code: "bad-request", message, details: { issues: [] } },
		};
	}
	if (error instanceof Unsupported) {
		return { ok: false, error: { code: "unsupported", message, details: {} } };
	}
	if (error instanceof UsageUnavailable) {
		return { ok: false, error: { code: "unavailable", message, details: {} } };
	}
	return { ok: false, error: { code: "internal", message, details: {} } };
}

/**
 * 使用量履歴コントローラーが無ければ利用不可として投げる
 *
 * @param usageHistory - 使用量履歴コントローラー
 * @returns 使用量履歴コントローラー
 */
function requireUsageHistory(
	usageHistory: UsageHistoryController | undefined,
): UsageHistoryController {
	if (usageHistory === undefined) {
		throw new UsageUnavailable("usage history is unavailable");
	}
	return usageHistory;
}

/**
 * 全プロバイダーのログイン状態を、設定の表示情報付きで返す
 *
 * @param controller - 認証コントローラー
 * @param providerSettings - プロバイダー設定コントローラー
 * @returns プロバイダーごとの状態
 */
async function providersStatus(
	controller: AuthController,
	providerSettings: ProviderSettingsController | undefined,
): Promise<{ providers: Record<string, unknown> }> {
	const entries = await Promise.all(
		PROVIDER_IDS.map(
			async (provider) =>
				[
					provider,
					await controller.status(provider).catch(
						(error: unknown) =>
							({
								busy: false,
								accounts: [],
								detail: error instanceof Error ? error.message : String(error),
							}) satisfies ProviderStatus,
					),
				] as const,
		),
	);
	return {
		providers: Object.fromEntries(
			entries.map(([provider, status]) => {
				const displayName = providerSettings?.displayName?.(provider);
				const visibleModels = providerSettings?.visibleModels?.(provider);
				const enabled = providerSettings?.enabled?.(provider);
				return [
					provider,
					{
						...status,
						...(displayName ? { displayName } : {}),
						...(visibleModels === undefined ? {} : { visibleModels }),
						...(enabled === false ? { enabled: false } : {}),
					},
				];
			}),
		),
	};
}

/**
 * 使用量履歴に関するエンドポイントを処理する
 *
 * @param endpoint - エンドポイント名
 * @param payload - リクエストのペイロード
 * @param usageHistory - 使用量履歴コントローラー
 * @returns 応答、対象外のエンドポイントなら undefined
 */
async function dispatchUsageHistory(
	endpoint: string,
	payload: unknown,
	usageHistory: UsageHistoryController | undefined,
): Promise<RpcResult<unknown> | undefined> {
	switch (endpoint) {
		case "usageDashboard": {
			const input = readUsageDashboard(payload);
			return ok(await requireUsageHistory(usageHistory).usageDashboard(input));
		}
		case "accountUsage": {
			const input = readAccountUsage(payload);
			return ok(await requireUsageHistory(usageHistory).accountUsage(input));
		}
		case "clearUsageHistory": {
			const provider = readClearUsage(payload);
			return ok(
				await requireUsageHistory(usageHistory).clearUsageHistory(provider),
			);
		}
		default:
			return undefined;
	}
}

/**
 * プロバイダー設定に関するエンドポイントを処理する
 *
 * @param endpoint - エンドポイント名
 * @param payload - リクエストのペイロード
 * @param providerSettings - プロバイダー設定コントローラー
 * @returns 応答、対象外のエンドポイントなら undefined
 */
async function dispatchProviderSettings(
	endpoint: string,
	payload: unknown,
	providerSettings: ProviderSettingsController | undefined,
): Promise<RpcResult<unknown> | undefined> {
	switch (endpoint) {
		case "providerSettings":
			if (!providerSettings) {
				throw new BadRequest("provider settings are unavailable");
			}
			return ok(
				await providerSettings.get(readProvider(payload), readForce(payload)),
			);
		case "setProviderSettings": {
			if (!providerSettings) {
				throw new BadRequest("provider settings are unavailable");
			}
			const provider = readProvider(payload);
			await providerSettings.set(provider, readField(payload, "settings"));
			return ok({ ok: true });
		}
		case "setProviderEnabled": {
			if (!providerSettings?.setEnabled) {
				throw new BadRequest("provider settings are unavailable");
			}
			const provider = readProvider(payload);
			const enabled = readField(payload, "enabled");
			if (typeof enabled !== "boolean") {
				throw new BadRequest("payload.enabled must be a boolean");
			}
			await providerSettings.setEnabled(provider, enabled);
			return ok({ ok: true });
		}
		default:
			return undefined;
	}
}

/**
 * ログインとアカウント操作に関するエンドポイントを処理する
 *
 * @param controller - 認証コントローラー
 * @param endpoint - エンドポイント名
 * @param payload - リクエストのペイロード
 * @param signal - 呼び出し元のキャンセルシグナル
 * @returns 応答、対象外のエンドポイントなら undefined
 */
async function dispatchAccount(
	controller: AuthController,
	endpoint: string,
	payload: unknown,
	signal: AbortSignal,
): Promise<RpcResult<unknown> | undefined> {
	switch (endpoint) {
		case "login": {
			const provider = readProvider(payload);
			return ok(
				await controller.login(provider, readLoginMethod(payload, provider)),
			);
		}
		case "manual": {
			const provider = readProvider(payload);
			await controller.manual(provider, readString(payload, "input"));
			return ok({ ok: true });
		}
		case "cancel":
			await controller.cancel(readProvider(payload));
			return ok({ ok: true });
		case "logout": {
			const provider = readProvider(payload);
			await controller.logout(provider, readString(payload, "account"));
			return ok({ ok: true });
		}
		case "setDefault": {
			const provider = readProvider(payload);
			await controller.setDefault(provider, readString(payload, "account"));
			return ok({ ok: true });
		}
		case "usage": {
			const provider = readProvider(payload);
			return ok(
				await controller.usage(
					provider,
					readString(payload, "account"),
					signal,
					readForce(payload),
				),
			);
		}
		default:
			return undefined;
	}
}

/**
 * リセット償還と画像・動画の読み出しに関するエンドポイントを処理する
 *
 * @param controller - 認証コントローラー
 * @param endpoint - エンドポイント名
 * @param payload - リクエストのペイロード
 * @param signal - 呼び出し元のキャンセルシグナル
 * @returns 応答、対象外のエンドポイントなら undefined
 */
async function dispatchResetAndMedia(
	controller: AuthController,
	endpoint: string,
	payload: unknown,
	signal: AbortSignal,
): Promise<RpcResult<unknown> | undefined> {
	switch (endpoint) {
		case "prepareReset":
			if (!controller.prepareReset) {
				throw new BadRequest("Reset redemption unavailable");
			}
			return ok(
				await controller.prepareReset(readString(payload, "account"), signal),
			);
		case "consumeReset":
			if (!controller.consumeReset) {
				throw new BadRequest("Reset redemption unavailable");
			}
			await controller.consumeReset(
				readString(payload, "account"),
				readString(payload, "ticket"),
				signal,
			);
			return ok({ ok: true });
		case "image":
			return ok(await controller.readImage(readImageRef(payload), signal));
		case "video":
			return ok(await controller.readVideo(readVideoName(payload), signal));
		default:
			return undefined;
	}
}

/**
 * 速度ティアに関するエンドポイントを処理する
 *
 * @param speed - 速度コントローラー
 * @param endpoint - エンドポイント名
 * @param payload - リクエストのペイロード
 * @returns 応答、対象外のエンドポイントなら undefined
 */
async function dispatchSpeed(
	speed: SpeedController,
	endpoint: string,
	payload: unknown,
): Promise<RpcResult<unknown> | undefined> {
	switch (endpoint) {
		case "speed":
			return ok(
				await speed.speed(readSessionId(payload), readOptionalModel(payload)),
			);
		case "setSpeed":
			await speed.setSpeed(
				readSessionId(payload),
				readSpeedTier(payload),
				readOptionalModel(payload),
			);
			return ok({ ok: true });
		default:
			return undefined;
	}
}

/**
 * プロキシとモデル既定値に関するエンドポイントを処理する
 *
 * @param proxy - プロキシ設定コントローラー
 * @param modelDefaults - モデル既定値コントローラー
 * @param endpoint - エンドポイント名
 * @param payload - リクエストのペイロード
 * @returns 応答、対象外のエンドポイントなら undefined
 */
async function dispatchConfig(
	proxy: ProxyConfigController | undefined,
	modelDefaults: ModelDefaultsController | undefined,
	endpoint: string,
	payload: unknown,
): Promise<RpcResult<unknown> | undefined> {
	switch (endpoint) {
		case "proxyGet":
			if (proxy === undefined) {
				throw new BadRequest("proxy configuration is unavailable");
			}
			return ok(await proxy.get());
		case "proxySet":
			if (proxy === undefined) {
				throw new BadRequest("proxy configuration is unavailable");
			}
			return ok(await proxy.set(readProxyInput(payload)));
		case "proxyTest":
			if (proxy === undefined) {
				throw new BadRequest("proxy configuration is unavailable");
			}
			return ok(await proxy.test(readProxyTestPayload(payload)));
		case "modelDefaults": {
			if (modelDefaults === undefined) {
				throw new BadRequest("model defaults are unavailable");
			}
			return ok(await modelDefaults.catalog(readForce(payload)));
		}
		case "setModelDefault":
			if (modelDefaults === undefined) {
				throw new BadRequest("model defaults are unavailable");
			}
			{
				const input = readModelDefaultInput(payload);
				await modelDefaults.set(input.provider, input.model, input.effort);
			}
			return ok({ ok: true });
		default:
			return undefined;
	}
}

async function dispatch(
	controller: AuthController,
	speed: SpeedController,
	proxy: ProxyConfigController | undefined,
	modelDefaults: ModelDefaultsController | undefined,
	endpoint: string,
	payload: unknown,
	signal: AbortSignal,
	providerSettings?: ProviderSettingsController,
	usageHistory?: UsageHistoryController,
): Promise<RpcResult<unknown>> {
	if (endpoint === "status") {
		return ok(await providersStatus(controller, providerSettings));
	}
	const result =
		(await dispatchUsageHistory(endpoint, payload, usageHistory)) ??
		(await dispatchProviderSettings(endpoint, payload, providerSettings)) ??
		(await dispatchAccount(controller, endpoint, payload, signal)) ??
		(await dispatchResetAndMedia(controller, endpoint, payload, signal)) ??
		(await dispatchSpeed(speed, endpoint, payload)) ??
		(await dispatchConfig(proxy, modelDefaults, endpoint, payload));
	if (result === undefined) {
		throw new BadRequest(`unknown /subscriptions-auth endpoint "${endpoint}"`);
	}
	return result;
}

/**
 * Register the `/subscriptions-auth` RPC channel when a host connection exists.
 *
 * @param ctx - the plugin context (headless profiles have no `connection`).
 * @param controller - the auth operations backing the endpoints.
 * @param speed - the per-session speed-tier state backing the Speed toggle.
 * @param proxy - optional proxy-config controller backing `proxyGet`/`proxySet`/`proxyTest`.
 * @param modelDefaults - optional per-model default-effort state backing `modelDefaults`/`setModelDefault`.
 * @param providerSettings - 任意のプロバイダー設定コントローラー
 * @param usageHistory - optional usage reader backing `accountUsage`/`clearUsageHistory`.
 */
export function registerAuthRpc(
	ctx: Context,
	controller: AuthController,
	speed: SpeedController,
	proxy?: ProxyConfigController,
	modelDefaults?: ModelDefaultsController,
	providerSettings?: ProviderSettingsController,
	usageHistory?: UsageHistoryController,
): void {
	ctx.inject(["connection"], (ctx) => {
		const connection = ctx.get("connection") as HostConnectionHandle;
		const handler: SubscriptionsRpcHandler = async (
			endpoint,
			payload,
			signal,
		) => {
			try {
				return await dispatch(
					controller,
					speed,
					proxy,
					modelDefaults,
					endpoint,
					payload,
					signal,
					providerSettings,
					usageHistory,
				);
			} catch (error) {
				return failure(error);
			}
		};
		for (const endpoint of SUBSCRIPTIONS_AUTH_ENDPOINTS) {
			ctx.effect(
				() =>
					(connection.fetch as { register: FetchRegisterCompat }).register(
						fetchRouteFor(endpoint, handler),
					),
				`dsh-plugin-subscriptions: /api/${SUBSCRIPTIONS_AUTH_PREFIX}${endpoint} route`,
			);
		}
	});
}

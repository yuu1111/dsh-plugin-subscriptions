import type { Context } from "@deepseek-ai/cordis";
import type {
	ConnectionRpcResult,
	HostConnectionHandle,
} from "@deepseek-ai/dsh-client-connection";
import { PROVIDER_IDS } from "../core/provider-id.js";
import type { GoogleOAuthSettings } from "../plugin/google-oauth-settings.js";
import { UsageUnavailable } from "../usage/service.js";
import {
	type UsageHistoryController,
	UsageQueryRejected,
} from "../usage/usage-rpc.js";
import { BadRequest, Unsupported } from "./rpc-errors.js";
import { fetchRouteFor } from "./rpc-fetch.js";
import {
	readAccountUsage,
	readBadge,
	readClearUsage,
	readField,
	readForce,
	readImageRef,
	readLoginInput,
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
	type PoolCooldownController,
	type ProviderSettingsController,
	type ProviderStatus,
	type ProxyConfigController,
	type SpeedController,
	SUBSCRIPTIONS_AUTH_ENDPOINTS,
	SUBSCRIPTIONS_AUTH_PREFIX,
	type SubscriptionsRpcHandler,
} from "./rpc-types.js";

function ok(value: unknown): ConnectionRpcResult<unknown> {
	return { ok: true, value };
}

function readActiveProvider(
	payload: unknown,
): Exclude<ReturnType<typeof readProvider>, "antigravity"> {
	const provider = readProvider(payload);
	if (provider === "antigravity") {
		throw new BadRequest("provider antigravity is retired");
	}
	return provider;
}

function failure(error: unknown): ConnectionRpcResult<unknown> {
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
 * 全プロバイダーのログイン状態を、設定の表示情報付きで返す
 *
 * @param controller - 認証コントローラー
 * @param providerSettings - プロバイダー設定コントローラー
 * @returns プロバイダーごとの状態
 */
async function providersStatus(
	controller: AuthController,
	providerSettings: ProviderSettingsController,
): Promise<{ providers: Record<string, unknown> }> {
	const entries = await Promise.all(
		PROVIDER_IDS.filter(
			(provider) =>
				provider !== "antigravity" &&
				(provider !== "google-ai-ultra" ||
					controller.providerAvailable?.(provider) === true),
		).map(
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
				const displayName = providerSettings.displayName(provider);
				const visibleModels = providerSettings.visibleModels(provider);
				const enabled = providerSettings.enabled(provider);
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
	usageHistory: UsageHistoryController,
): Promise<ConnectionRpcResult<unknown> | undefined> {
	switch (endpoint) {
		case "usageDashboard": {
			const input = readUsageDashboard(payload);
			return ok(await usageHistory.usageDashboard(input));
		}
		case "accountUsage": {
			const input = readAccountUsage(payload);
			return ok(await usageHistory.accountUsage(input));
		}
		case "clearUsageHistory": {
			const provider = readClearUsage(payload);
			return ok(await usageHistory.clearUsageHistory(provider));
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
	providerSettings: ProviderSettingsController,
): Promise<ConnectionRpcResult<unknown> | undefined> {
	switch (endpoint) {
		case "providerSettings":
			return ok(
				await providerSettings.get(
					readActiveProvider(payload),
					readForce(payload),
				),
			);
		case "setProviderSettings": {
			const provider = readActiveProvider(payload);
			await providerSettings.set(provider, readField(payload, "settings"));
			return ok({ ok: true });
		}
		case "codexNativeCompaction": {
			const enabled = readField(payload, "enabled");
			if (enabled !== undefined && typeof enabled !== "boolean") {
				throw new BadRequest("enabled must be a boolean");
			}
			if (!providerSettings.codexNativeCompaction) {
				throw new Unsupported("Codex native compaction is unavailable");
			}
			return ok(await providerSettings.codexNativeCompaction(enabled));
		}
		case "setProviderEnabled": {
			const provider = readActiveProvider(payload);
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
): Promise<ConnectionRpcResult<unknown> | undefined> {
	switch (endpoint) {
		case "login": {
			const provider = readActiveProvider(payload);
			return ok(
				await controller.login(
					provider,
					readLoginMethod(payload, provider),
					provider === "qwen" || provider === "glm"
						? readLoginInput(payload)
						: undefined,
				),
			);
		}
		case "qwenConsoleLogin":
			if (controller.qwenConsoleLogin === undefined) {
				throw new BadRequest("Qwen console login is unavailable");
			}
			return ok(
				await controller.qwenConsoleLogin(readString(payload, "account")),
			);
		case "manual": {
			const provider = readActiveProvider(payload);
			await controller.manual(provider, readString(payload, "input"));
			return ok({ ok: true });
		}
		case "cancel":
			await controller.cancel(readActiveProvider(payload));
			return ok({ ok: true });
		case "logout": {
			const provider = readActiveProvider(payload);
			await controller.logout(provider, readString(payload, "account"));
			return ok({ ok: true });
		}
		case "setDefault": {
			const provider = readActiveProvider(payload);
			await controller.setDefault(provider, readString(payload, "account"));
			return ok({ ok: true });
		}
		case "revokeGoogleGrant": {
			if (controller.revokeGoogleGrant === undefined) {
				throw new Unsupported(
					"Google AI Ultra grant revocation is not available",
				);
			}
			await controller.revokeGoogleGrant(
				readString(payload, "account"),
				signal,
			);
			return ok({ ok: true });
		}
		case "usage": {
			const provider = readActiveProvider(payload);
			return ok(
				await controller.usage(
					provider,
					readString(payload, "account"),
					signal,
					readForce(payload),
					readBadge(payload),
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
): Promise<ConnectionRpcResult<unknown> | undefined> {
	switch (endpoint) {
		case "prepareReset":
			return ok(
				await controller.prepareReset(readString(payload, "account"), signal),
			);
		case "consumeReset": {
			const outcome = await controller.consumeReset(
				readString(payload, "account"),
				readString(payload, "ticket"),
				signal,
			);
			return ok({ ok: true, outcome });
		}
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
): Promise<ConnectionRpcResult<unknown> | undefined> {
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
	proxy: ProxyConfigController,
	modelDefaults: ModelDefaultsController,
	endpoint: string,
	payload: unknown,
): Promise<ConnectionRpcResult<unknown> | undefined> {
	switch (endpoint) {
		case "proxyGet":
			return ok(await proxy.get());
		case "proxySet":
			return ok(await proxy.set(readProxyInput(payload)));
		case "proxyTest":
			return ok(await proxy.test(readProxyTestPayload(payload)));
		case "modelDefaults":
			return ok(await modelDefaults.catalog(readForce(payload)));
		case "setModelDefault": {
			const input = readModelDefaultInput(payload);
			await modelDefaults.set(input.provider, input.model, input.effort);
			return ok({ ok: true });
		}
		default:
			return undefined;
	}
}

async function dispatch(
	controller: AuthController,
	speed: SpeedController,
	proxy: ProxyConfigController,
	modelDefaults: ModelDefaultsController,
	endpoint: string,
	payload: unknown,
	signal: AbortSignal,
	providerSettings: ProviderSettingsController,
	usageHistory: UsageHistoryController,
	poolCooldown: PoolCooldownController | undefined,
	googleOAuthSettings: GoogleOAuthSettings | undefined,
): Promise<ConnectionRpcResult<unknown>> {
	if (endpoint === "status") {
		return ok({
			...(await providersStatus(controller, providerSettings)),
			...(googleOAuthSettings && { googleOAuthSettings: true }),
			...(poolCooldown === undefined
				? {}
				: { poolCooldown: poolCooldown.get() }),
		});
	}
	if (endpoint === "setPoolCooldown") {
		if (poolCooldown === undefined) {
			throw new Unsupported("pool cooldown is unavailable");
		}
		const enabled = readField(payload, "enabled");
		if (typeof enabled !== "boolean") {
			throw new BadRequest("enabled must be a boolean");
		}
		await poolCooldown.set(enabled);
		return ok({ ok: true, cooldown: enabled });
	}
	if (endpoint === "googleOAuthGet" || endpoint === "googleOAuthSet") {
		if (!googleOAuthSettings) {
			throw new Unsupported(
				"An approved Google AI Ultra deployment is required.",
			);
		}
		if (endpoint === "googleOAuthSet") {
			await googleOAuthSettings.set(payload);
		}
		return ok(await googleOAuthSettings.get());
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
 * ホスト接続があれば `/subscriptions-auth` RPC チャネルを登録する
 *
 * @param ctx - プラグインのコンテキスト（ヘッドレスプロファイルには `connection` がない）
 * @param controller - エンドポイントが使う認証操作
 * @param speed - 速度切り替えで使うセッションごとの速度ティアの状態
 * @param proxy - `proxyGet`/`proxySet`/`proxyTest` が使う、プロキシ設定コントローラー
 * @param modelDefaults - `modelDefaults`/`setModelDefault` が使う、モデルごとの既定 effort の状態
 * @param providerSettings - プロバイダー設定コントローラー
 * @param usageHistory - `accountUsage`/`clearUsageHistory` が使う、使用量読み取り機能
 */
export function registerAuthRpc(
	ctx: Context,
	controller: AuthController,
	speed: SpeedController,
	proxy: ProxyConfigController,
	modelDefaults: ModelDefaultsController,
	providerSettings: ProviderSettingsController,
	usageHistory: UsageHistoryController,
	poolCooldown?: PoolCooldownController,
	googleOAuthSettings?: GoogleOAuthSettings,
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
					poolCooldown,
					googleOAuthSettings,
				);
			} catch (error) {
				return failure(error);
			}
		};
		for (const endpoint of SUBSCRIPTIONS_AUTH_ENDPOINTS) {
			ctx.effect(
				() => connection.fetch.register(fetchRouteFor(endpoint, handler)),
				`dsh-plugin-subscriptions: /api/${SUBSCRIPTIONS_AUTH_PREFIX}${endpoint} route`,
			);
		}
	});
}

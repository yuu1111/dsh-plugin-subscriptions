import type { Context } from "@deepseek-ai/cordis";
import { accountOf } from "./auth/accounts.js";
import { SubscriptionsAuthController } from "./auth/controller.js";
import { DeviceFlowManager } from "./auth/device-flow.js";
import { OAuthFlowManager } from "./auth/oauth-flow.js";
import { registerAuthRpc } from "./auth/rpc.js";
import { listAccounts } from "./auth/store.js";
import * as pluginConfig from "./config.js";
import { defined } from "./core/defined.js";
import {
	ensureConnectAttemptTimeout,
	proxyGetConfig,
	proxySetConfig,
	proxyTestConnection,
	restoreConnectAttemptTimeout,
} from "./core/http.js";
import {
	startCatalogRefreshEffect,
	startClaudeKeychainSync,
} from "./plugin/background.js";
import {
	createModelDefaultsController,
	createResetRedemption,
	createSpeedController,
} from "./plugin/controllers.js";
import { createPool } from "./plugin/pool.js";
import { createProviderSettingsController } from "./plugin/provider-settings.js";
import { createAntigravityProvider } from "./plugin/providers/antigravity.js";
import { createClaudeProvider } from "./plugin/providers/claude.js";
import { createCodexProvider } from "./plugin/providers/codex.js";
import { createCopilotProvider } from "./plugin/providers/copilot.js";
import { createGrokProvider } from "./plugin/providers/grok.js";
import { resolveConfig } from "./plugin/resolve-config.js";
import { createRuntime } from "./plugin/runtime.js";
import { createSpeedState } from "./plugin/speed.js";
import { registerSwitchCompaction } from "./plugin/switch-compaction.js";
import {
	registerCodexWebSearch,
	registerSubscriptionTools,
} from "./plugin/tools.js";
import { createUsageTracking } from "./plugin/usage.js";
import { presentedVersion } from "./providers/base/presented-version.js";
import { loadModelDefaults } from "./settings/model-defaults.js";
import { ProviderSettingsStore } from "./settings/provider-settings.js";
import { createUsageHistoryController } from "./usage/usage-rpc.js";

export type { ProviderStatus } from "./auth/rpc-types.js";
export type {
	AntigravitySession,
	ClaudeSession,
	CodexSession,
	CopilotSession,
	GrokSession,
} from "./auth/session-types.js";
export type { ProviderId } from "./core/provider-id.js";
export type { RateLimitConfig, RateLimitWait } from "./core/rate-limit.js";
export type { ProviderUsage, UsageWindow } from "./core/usage-types.js";
export type { ModelEntry } from "./providers/base/models.js";
export type {
	AccountPreferences,
	ProviderPreferences,
} from "./settings/preferences-types.js";

/**
 * プラグインの設定スキーマ
 */
export const Config = pluginConfig.Config;

/**
 * プラグイン設定の型
 */
export type Config = pluginConfig.Config;

/**
 * プラグイン名
 */
export const name = pluginConfig.name;

/**
 * ストリームの無通信を許容する既定のミリ秒数
 */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS =
	pluginConfig.DEFAULT_STREAM_IDLE_TIMEOUT_MS;

/**
 * プラグインが必要とするサービス
 */
export const inject = ["llm"];

/**
 * プラグインを登録する
 *
 * @param ctx - プラグインのコンテキスト
 * @param config - プラグインの設定
 */
export function apply(ctx: Context, config: Config): void {
	const previousAttemptTimeout = ensureConnectAttemptTimeout();
	ctx.effect(
		() => () => {
			restoreConnectAttemptTimeout(previousAttemptTimeout);
		},
		"dsh-plugin-subscriptions: connect attempt timeout",
	);
	const preferences = new ProviderSettingsStore();
	const resolved = resolveConfig(config);
	registerSwitchCompaction(ctx, resolved.providers);
	const flows = new OAuthFlowManager();
	const deviceFlows = new DeviceFlowManager();
	void loadModelDefaults().then((warning) => {
		if (warning !== undefined) {
			ctx.logger.warn(
				"dsh-plugin-subscriptions: could not load all model defaults; check model-defaults.json",
			);
		}
	});
	const speedState = createSpeedState(ctx, preferences);
	const usage = createUsageTracking(ctx, (message) => {
		ctx.logger.warn(`dsh-plugin-subscriptions: ${message}`);
	});
	const runtime = createRuntime(
		ctx,
		config,
		resolved,
		preferences,
		speedState,
		usage,
	);
	const {
		codexVersion,
		claudeVersion,
		resolveAttachments,
		usageFetchers,
		authChanged,
	} = runtime;
	const { usageService } = usage;
	for (const provider of resolved.providers) {
		switch (provider) {
			case "codex":
				createCodexProvider(runtime);
				break;
			case "claude":
				createClaudeProvider(runtime);
				break;
			case "grok":
				createGrokProvider(runtime);
				break;
			case "copilot":
				createCopilotProvider(runtime);
				break;
			case "antigravity":
				createAntigravityProvider(runtime);
				break;
		}
	}

	const { poolTierIds } = createPool(runtime, usage);

	const speed = createSpeedController(runtime, speedState);
	const modelDefaults = createModelDefaultsController(runtime, poolTierIds);
	const resetRedemption = createResetRedemption(runtime, usage);
	registerAuthRpc(
		ctx,
		new SubscriptionsAuthController(
			flows,
			deviceFlows,
			authChanged,
			resolveAttachments,
			usageFetchers,
			runtime.poolUsage,
			config.antigravity,
			{
				...(resolved.providers.includes("codex")
					? {
							codex:
								config.codexClientVersion === undefined
									? presentedVersion(codexVersion)
									: async () => ({
											version: defined(
												config.codexClientVersion,
												"config.codexClientVersion is missing",
											),
											source: "config" as const,
										}),
						}
					: {}),
				...(resolved.providers.includes("claude")
					? { claude: presentedVersion(claudeVersion) }
					: {}),
			},
			resetRedemption,
			(provider, account) => runtime.poolHealth?.clear(provider, account),
			(provider) => preferences.providerEnabled(provider),
		),
		speed,
		{
			get: () => proxyGetConfig(),
			set: (input) => proxySetConfig(input),
			test: (payload) => proxyTestConnection(payload.url, payload.proxy),
		},
		modelDefaults,
		createProviderSettingsController(runtime, {
			flows,
			poolTierIds,
		}),
		createUsageHistoryController(usageService, async (provider) =>
			(await listAccounts(provider)).map(({ key, session }) => {
				const label = accountOf(provider, session);
				return label === undefined ? { key } : { key, label };
			}),
		),
	);

	startCatalogRefreshEffect(runtime);
	startClaudeKeychainSync(runtime);
	registerCodexWebSearch(runtime);
	registerSubscriptionTools(runtime);
}

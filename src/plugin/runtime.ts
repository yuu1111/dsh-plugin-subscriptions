import type { Context } from "@deepseek-ai/cordis";
import type { AttachmentStore } from "@deepseek-ai/dsh-attachment";
import type { AdapterRegistrationHandle } from "@deepseek-ai/dsh-llm";
import { accountOf } from "../auth/accounts.js";
import type {
	ClaudeSession,
	CodexSession,
	GrokSession,
	StoredSession,
} from "../auth/session-types.js";
import type { Config } from "../config.js";
import type { ProviderId } from "../core/provider-id.js";
import type { SpeedTier } from "../core/speed-tier.js";
import type {
	AccountAwareAdapter,
	AccountTokenManager,
} from "../providers/base/accounts.js";
import { ClaudeCliVersionCache } from "../providers/claude/cli-version.js";
import type { CodexAdapter } from "../providers/codex/adapter.js";
import { CodexClientVersionCache } from "../providers/codex/client-version.js";
import type { CopilotAdapter } from "../providers/copilot/adapter.js";
import type { GrokAdapter } from "../providers/grok/adapter.js";
import { AccountPreferencesAdapter } from "../providers/pool/account-preferences.js";
import type { PoolAdapter } from "../providers/pool/adapter.js";
import type { PoolHealthRegistry } from "../providers/pool/health.js";
import { ImageAccountPool } from "../providers/pool/image.js";
import type { PoolUsageTracker } from "../providers/pool/usage.js";
import type { ProviderSettingsStore } from "../settings/provider-settings.js";
import type { HostPathMapper } from "../translate/resolved.js";
import type { UsageFetchers } from "../usage/snapshot-hook.js";
import type { SpeedState } from "./speed.js";
import type { UsageTracking } from "./usage.js";

/**
 * Everything `apply` resolves from the plugin config. Validated once, up front,
 * so the pieces built from it never see an out-of-range value.
 */
export interface ResolvedConfig {
	providers: ProviderId[];
	streamIdleTimeoutMs: number;
	claudePromptCacheTtl: "5m" | "1h";
	claudeDeferTools: readonly string[];
	rateLimit: ReturnType<
		typeof import("../core/rate-limit.js").resolveRateLimitWait
	>;
	catalog: ReturnType<typeof import("../config.js").resolveCatalog>;
	overridden: ReadonlySet<ProviderId>;
}

/**
 * The state the plugin parts share. The adapters and token managers are filled
 * in as the providers are built, and the pool is built after them, so each of
 * these is read lazily (`runtime.poolAdapter?.…`) and never captured by value:
 * a captured copy would stay `undefined` forever.
 */
export interface Runtime {
	ctx: Context;
	config: Config;
	resolved: ResolvedConfig;
	preferences: ProviderSettingsStore;
	codexVersion: CodexClientVersionCache;
	claudeVersion: ClaudeCliVersionCache;
	onWarn: (message: string) => void;
	resolveAttachments: () => AttachmentStore | undefined;
	resolveHostPathMapper: () => HostPathMapper | undefined;
	handles: Map<string, AdapterRegistrationHandle>;
	adapters: Map<ProviderId, AccountAwareAdapter>;
	memberAdapters: Map<ProviderId, AccountAwareAdapter>;
	accountTokens: Map<ProviderId, AccountTokenManager<StoredSession>>;
	usageFetchers: UsageFetchers;
	imagePool: ImageAccountPool;
	// Re-announces every route after the catalog or settings changed.
	catalogChanged: () => void;
	// Drops what an account change invalidates, then re-announces the routes.
	authChanged: (provider: ProviderId, account?: string) => void;
	// Wraps an adapter in its account-preference route and registers it with the host.
	register: (
		provider: ProviderId,
		adapter: AccountAwareAdapter,
	) => AdapterRegistrationHandle;
	selectedSpeed: (sessionId: string, model?: string) => SpeedTier;
	codexTokens?: AccountTokenManager<CodexSession>;
	claudeTokens?: AccountTokenManager<ClaudeSession>;
	grokTokens?: AccountTokenManager<GrokSession>;
	codexAdapter?: CodexAdapter;
	grokAdapter?: GrokAdapter;
	copilotAdapter?: CopilotAdapter;
	poolHealth?: PoolHealthRegistry;
	poolUsage?: PoolUsageTracker;
	poolAdapter?: PoolAdapter;
}

/**
 * Assembles the shared state. The callbacks read `runtime` lazily, because the
 * pool, adapters and token managers are only assigned while the providers are
 * built and the callbacks fire later, on auth and catalog changes.
 *
 * @param ctx - プラグインコンテキスト
 * @param config - プラグイン設定
 * @param resolved - 解決済み設定
 * @param preferences - プロバイダー設定ストア
 * @param speed - 速度ティアの状態
 * @param usage - 使用量トラッキング
 * @returns 組み立てたランタイム
 */
export function createRuntime(
	ctx: Context,
	config: Config,
	resolved: ResolvedConfig,
	preferences: ProviderSettingsStore,
	speed: SpeedState,
	usage: UsageTracking,
): Runtime {
	const codexVersion = new CodexClientVersionCache();
	const claudeVersion = new ClaudeCliVersionCache();
	const onWarn = (message: string): void => {
		ctx.logger.warn(`dsh-plugin-subscriptions: ${message}`);
	};
	const resolveAttachments = (): AttachmentStore | undefined =>
		ctx.get("attachments") as AttachmentStore | undefined;
	const resolveHostPathMapper = (): HostPathMapper | undefined => {
		const fs = ctx.get("fs") as
			| { processPathFromHostPath?: HostPathMapper }
			| undefined;
		const map = fs?.processPathFromHostPath;
		return typeof map === "function"
			? (hostPath) => map.call(fs, hostPath)
			: undefined;
	};
	const handles = new Map<string, AdapterRegistrationHandle>();
	const adapters = new Map<ProviderId, AccountAwareAdapter>();
	const accountTokens = new Map<
		ProviderId,
		AccountTokenManager<StoredSession>
	>();
	const memberAdapters = new Map<ProviderId, AccountAwareAdapter>();
	const usageFetchers: UsageFetchers = {};
	const imagePool = new ImageAccountPool({
		enabled:
			config.pool?.enabled !== false && (config.pool?.autoAccounts ?? true),
		onWarn,
	});
	const runtime: Runtime = {
		ctx,
		config,
		resolved,
		preferences,
		codexVersion,
		claudeVersion,
		onWarn,
		resolveAttachments,
		resolveHostPathMapper,
		handles,
		adapters,
		memberAdapters,
		accountTokens,
		usageFetchers,
		imagePool,
		selectedSpeed: speed.selectedSpeed,
		catalogChanged: () => {
			runtime.poolAdapter?.invalidate();
			for (const [route, handle] of handles) {
				handle.replace([route]);
			}
		},
		authChanged: (provider, account) => {
			if (provider === "codex" || provider === "grok") {
				imagePool.clear(provider, account);
			}
			if (provider === "copilot") {
				runtime.copilotAdapter?.clearReplayState();
			}
			adapters.get(provider)?.clearAccountCatalog(account);
			runtime.poolHealth?.clear(provider, account);
			runtime.poolUsage?.invalidate(provider, account);
			runtime.poolAdapter?.invalidate();
			for (const [route, handle] of handles) {
				handle.replace([route]);
			}
		},
		register: (provider, adapter) => {
			const route = new AccountPreferencesAdapter({
				provider,
				adapter,
				settings: preferences,
				pool: () => runtime.poolAdapter,
				onRequestEnd: usage.onRequestEnd,
				enabled: () => preferences.providerEnabled(provider),
				accounts: async () =>
					((await accountTokens.get(provider)?.list()) ?? []).map(
						({ key, session }) => ({
							key,
							label: accountOf(provider, session) ?? key,
						}),
					),
			});
			memberAdapters.set(provider, route.poolMember());
			return ctx.llm.registerAdapter([provider], route);
		},
	};
	return runtime;
}

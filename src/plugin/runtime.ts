import type { Context } from "@deepseek-ai/cordis";
import type { AttachmentStore } from "@deepseek-ai/dsh-attachment";
import type { AdapterRegistrationHandle } from "@deepseek-ai/dsh-llm";
import type {
	ClaudeSession,
	CodexSession,
	GrokSession,
	StoredSession,
} from "../auth/store.js";
import type { Config } from "../config.js";
import type { ProviderId } from "../core/provider-id.js";
import type { AccountAwareAdapter, AccountTokenManager } from "../providers/base/accounts.js";
import type { ClaudeCliVersionCache } from "../providers/claude/cli-version.js";
import type { CodexClientVersionCache } from "../providers/codex/client-version.js";
import type { CodexAdapter } from "../providers/codex/adapter.js";
import type { CopilotAdapter } from "../providers/copilot/adapter.js";
import type { GrokAdapter } from "../providers/grok/adapter.js";
import type { PoolAdapter } from "../providers/pool/adapter.js";
import type { PoolHealthRegistry } from "../providers/pool/health.js";
import type { ImageAccountPool } from "../providers/pool/image.js";
import type { PoolUsageTracker } from "../providers/pool/usage.js";
import type { ProviderSettingsStore } from "../settings/provider-settings.js";
import type { HostPathMapper } from "../translate/resolved.js";
import type { UsageFetchers } from "../usage/snapshot-hook.js";

/**
 * Everything `apply` resolves from the plugin config. Validated once, up front,
 * so the pieces built from it never see an out-of-range value.
 */
export interface ResolvedConfig {
	providers: ProviderId[];
	streamIdleTimeoutMs: number;
	claudePromptCacheTtl: "5m" | "1h";
	claudeDeferTools: readonly string[];
	rateLimit: ReturnType<typeof import("../core/rate-limit.js").resolveRateLimitWait>;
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

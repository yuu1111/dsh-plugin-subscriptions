import type { AttachmentStore } from "@deepseek-ai/dsh-attachment";
import type { ClaudeSession } from "../../auth/session-types.js";
import type { FetchFn } from "../../core/async.js";
import type { RateLimitWait } from "../../core/rate-limit.js";
import type { PromptCacheTtl } from "../../translate/anthropic-cache.js";
import type { HostPathMapper } from "../../translate/resolved.js";
import type { AccountTokenManager } from "../base/accounts.js";
import type { CatalogPersistence } from "../base/catalog-cache.js";
import type { ModelEntry } from "../base/models.js";
import type { PoolAdapter } from "../pool/adapter.js";

/**
 * {@link ClaudeAdapter} のコンストラクターが受け取る依存オブジェクト
 */
export interface ClaudeAdapterOptions {
	models: readonly ModelEntry[];
	streamIdleTimeoutMs: number;
	tokens: AccountTokenManager<ClaudeSession>;
	pool?: () => PoolAdapter | undefined;
	discovery: boolean;
	fetchFn?: FetchFn;
	onWarn?: (message: string) => void;
	rateLimit?: RateLimitWait;
	resolveAttachments?: () => AttachmentStore | undefined;
	resolveHostPathMapper?: () => HostPathMapper | undefined;
	catalogStore?: CatalogPersistence;
	onCatalogChanged?: () => void;
	accountCatalogStore?: (account: string) => CatalogPersistence;

	defaultEffortOf?: (model: string) => string | undefined;
	resolveCliVersion?: () => Promise<string>;
	promptCacheTtl?: PromptCacheTtl;

	promptCacheTtlOverride?: () => PromptCacheTtl | undefined;

	deferToolPatterns?: () => readonly string[];
}

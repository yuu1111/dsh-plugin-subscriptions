import type { AttachmentStore } from "@deepseek-ai/dsh-attachment";
import type { AntigravitySession } from "../../auth/session-types.js";
import type { FetchFn } from "../../core/async.js";
import type { RateLimitWait } from "../../core/rate-limit.js";
import type { AccountTokenManager } from "../base/accounts.js";
import type { CatalogPersistence } from "../base/catalog-cache.js";
import type { ModelEntry } from "../base/models.js";
import type { PoolAdapter } from "../pool/adapter.js";
import type { AntigravityRuntimeConfig } from "./config.js";

/**
 * Antigravity アダプターの生成オプション
 */
export interface AntigravityAdapterOptions {
	models: readonly ModelEntry[];
	streamIdleTimeoutMs: number;
	tokens: AccountTokenManager<AntigravitySession>;
	pool?: () => PoolAdapter | undefined;
	rateLimit?: RateLimitWait;
	discovery: boolean;
	runtime?: AntigravityRuntimeConfig;
	onWarn?: (message: string) => void;
	fetchFn?: FetchFn;
	resolveAttachments?: () => AttachmentStore | undefined;
	catalogStore?: CatalogPersistence;
	onCatalogChanged?: () => void;
	accountCatalogStore?: (account: string) => CatalogPersistence;
	defaultEffortOf?: (model: string) => string | undefined;
}

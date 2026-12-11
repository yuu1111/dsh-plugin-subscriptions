import type { AttachmentStore } from "@deepseek-ai/dsh-attachment";
import type { GrokSession } from "../../auth/session-types.js";
import type { FetchFn } from "../../core/async.js";
import type { RateLimitWait } from "../../core/rate-limit.js";
import type { AccountTokenManager } from "../base/accounts.js";
import type { CatalogPersistence } from "../base/catalog-cache.js";
import type { ModelEntry } from "../base/models.js";
import type { PoolAdapter } from "../pool/adapter.js";

/**
 * {@link GrokAdapter} のコンストラクターが受け取る依存オブジェクト
 */
export interface GrokAdapterOptions {
	models: readonly ModelEntry[];
	streamIdleTimeoutMs: number;
	tokens: AccountTokenManager<GrokSession>;
	pool?: () => PoolAdapter | undefined;
	discovery: boolean;
	onWarn?: (message: string) => void;
	fetchFn?: FetchFn;
	resolveAttachments?: () => AttachmentStore | undefined;
	catalogStore?: CatalogPersistence;
	onCatalogChanged?: () => void;
	accountCatalogStore?: (account: string) => CatalogPersistence;

	defaultEffortOf?: (model: string) => string | undefined;

	contextWindowOf?: (model: string) => number | undefined;
	rateLimit?: RateLimitWait;
}

import type { AttachmentStore } from "@deepseek-ai/dsh-attachment";
import type { CodexSession } from "../../auth/session-types.js";
import type { FetchFn } from "../../core/async.js";
import type { RateLimitWait } from "../../core/rate-limit.js";
import type { AccountTokenManager } from "../base/accounts.js";
import type { CatalogPersistence } from "../base/catalog-cache.js";
import type { ModelEntry } from "../base/models.js";
import type { PoolAdapter } from "../pool/adapter.js";

/**
 * {@link CodexAdapter} のコンストラクターが受け取る依存オブジェクト
 */
export interface CodexAdapterOptions {
	clientVersion?: string;
	resolveClientVersion?: () => Promise<string>;
	models: readonly ModelEntry[];
	streamIdleTimeoutMs: number;
	tokens: AccountTokenManager<CodexSession>;
	pool?: () => PoolAdapter | undefined;
	discovery: boolean;
	onWarn?: (message: string) => void;
	fetchFn?: FetchFn;
	resolveAttachments?: () => AttachmentStore | undefined;
	catalogStore?: CatalogPersistence;
	onCatalogChanged?: () => void;
	accountCatalogStore?: (account: string) => CatalogPersistence;
	discoveryTimeoutMs?: number;
	rateLimit?: RateLimitWait;

	defaultEffortOf?: (model: string) => string | undefined;
	contextWindowOf?: (model: string) => number | undefined;
	defaultContextWindow?: () => number | undefined;
	defaultMaxTokens?: () => number | undefined;

	speedFor?: (
		sessionId: string | undefined,
		model: string,
	) => Promise<boolean> | boolean;
}

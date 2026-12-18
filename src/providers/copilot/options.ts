import type { AttachmentStore } from "@deepseek-ai/dsh-attachment";
import type { CopilotSession } from "../../auth/session-types.js";
import type { RateLimitWait } from "../../core/rate-limit.js";
import type { HostPathMapper } from "../../translate/resolved.js";
import type { AccountTokenManager } from "../base/accounts.js";
import type { CatalogPersistence } from "../base/catalog-cache.js";
import type { ModelEntry } from "../base/models.js";
import type { PoolAdapter } from "../pool/adapter.js";

/**
 * {@link CopilotAdapter} のコンストラクターが受け取る依存オブジェクト
 */
export interface CopilotAdapterOptions {
	models: readonly ModelEntry[];
	streamIdleTimeoutMs: number;
	tokens: AccountTokenManager<CopilotSession>;
	pool: () => PoolAdapter | undefined;
	discovery: boolean;
	onWarn: (message: string) => void;
	resolveAttachments: () => AttachmentStore | undefined;
	resolveHostPathMapper?: () => HostPathMapper | undefined;
	catalogStore: CatalogPersistence;
	onCatalogChanged: () => void;
	accountCatalogStore: (account: string) => CatalogPersistence;
	rateLimit: RateLimitWait;

	defaultEffortOf: (model: string) => string | undefined;
}

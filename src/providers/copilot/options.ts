import type { AttachmentStore } from "@deepseek-ai/dsh-attachment";
import type { CopilotSession } from "../../auth/session-types.js";
import type { FetchFn } from "../../core/async.js";
import type { RateLimitWait } from "../../core/rate-limit.js";
import type { AccountTokenManager } from "../base/accounts.js";
import type { CatalogPersistence } from "../base/catalog-cache.js";
import type { ModelEntry } from "../base/models.js";
import type { PoolAdapter } from "../pool/adapter.js";

/**
 * Constructor dependencies for {@link CopilotAdapter}.
 */
export interface CopilotAdapterOptions {
	models: readonly ModelEntry[];
	streamIdleTimeoutMs: number;
	tokens: AccountTokenManager<CopilotSession>;
	// Late-bound pool facade (wired after adapter construction); pools list under their first member's provider.
	pool?: () => PoolAdapter | undefined;
	// Whether to fetch the live catalog when logged in (false when config `models` overrides).
	discovery: boolean;
	// Warning sink for discovery failures that fall back to the static catalog.
	onWarn?: (message: string) => void;
	// Fetch implementation for discovery (defaults to the proxy-aware fetch).
	fetchFn?: FetchFn;
	// Resolve the attachment service per request; absent means image requests fail loudly.
	resolveAttachments?: () => AttachmentStore | undefined;
	// Durable catalog store seeding capability metadata across restarts.
	catalogStore?: CatalogPersistence;
	onCatalogChanged?: () => void;
	accountCatalogStore?: (account: string) => CatalogPersistence;
	// How long this route may hold a turn open waiting for a rate-limit window; defaults to waiting on, six-hour ceiling.
	rateLimit?: RateLimitWait;

	// Per-model default reasoning effort override (the Settings page's picker).
	// Returns the user-configured default for one model, or undefined to follow
	// the provider's own default.
	defaultEffortOf?: (model: string) => string | undefined;
}

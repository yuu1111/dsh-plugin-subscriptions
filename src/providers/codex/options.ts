import type { AttachmentStore } from "@deepseek-ai/dsh-attachment";
import type { CodexSession } from "../../auth/session-types.js";
import type { FetchFn } from "../../core/async.js";
import type { RateLimitWait } from "../../core/rate-limit.js";
import type { AccountTokenManager } from "../base/accounts.js";
import type { CatalogPersistence } from "../base/catalog-cache.js";
import type { ModelEntry } from "../base/models.js";
import type { PoolAdapter } from "../pool/adapter.js";

/**
 * Constructor dependencies for {@link CodexAdapter}.
 */
export interface CodexAdapterOptions {
	// Catalog compatibility version; defaults to the verified stable CLI version.
	clientVersion?: string;
	// Automatic lookup used only when no explicit compatibility version is set.
	resolveClientVersion?: () => Promise<string>;
	models: readonly ModelEntry[];
	streamIdleTimeoutMs: number;
	tokens: AccountTokenManager<CodexSession>;
	// Late-bound pool facade (wired after adapter construction); pools list under their first member's provider.
	pool?: () => PoolAdapter | undefined;
	// Whether to fetch the live catalog when logged in (false when config `models` overrides).
	discovery: boolean;
	// Warning sink for discovery failures that fall back to the static catalog.
	onWarn?: (message: string) => void;
	// Fetch implementation for discovery (defaults to global fetch).
	fetchFn?: FetchFn;
	// Resolve the attachment service per request; absent means image requests fail loudly.
	resolveAttachments?: () => AttachmentStore | undefined;
	// Durable catalog store seeding capability metadata across restarts.
	catalogStore?: CatalogPersistence;
	onCatalogChanged?: () => void;
	// Durable store for one NON-default account's catalog (the default's lives in `catalogStore`).
	accountCatalogStore?: (account: string) => CatalogPersistence;
	// Per-account catalog bound for the picker union (defaults to {@link DISCOVERY_TIMEOUT_MS}).
	discoveryTimeoutMs?: number;
	// How long this route may hold a turn open waiting for a rate-limit window; defaults to waiting on, six-hour ceiling.
	rateLimit?: RateLimitWait;

	// Per-model default reasoning effort override (the Settings page's picker).
	// Returns the user-configured default for one model, or undefined to follow
	// the provider's own default.
	defaultEffortOf?: (model: string) => string | undefined;
	contextWindowOf?: (model: string) => number | undefined;
	defaultContextWindow?: () => number | undefined;
	defaultMaxTokens?: () => number | undefined;

	// Per-request speed lookup (the composer Speed toggle's host half). Returns
	// whether this session's current choice sends the model on the fast tier;
	// absent means every request stays on standard routing.
	speedFor?: (
		sessionId: string | undefined,
		model: string,
	) => Promise<boolean> | boolean;
}

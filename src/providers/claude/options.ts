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
 * Constructor dependencies for {@link ClaudeAdapter}.
 */
export interface ClaudeAdapterOptions {
	models: readonly ModelEntry[];
	streamIdleTimeoutMs: number;
	tokens: AccountTokenManager<ClaudeSession>;
	// Late-bound pool facade (wired after adapter construction); pools list under their first member's provider.
	pool?: () => PoolAdapter | undefined;
	// Whether to fetch the live catalog when logged in (false when config `models` overrides).
	discovery: boolean;
	fetchFn?: FetchFn;
	onWarn?: (message: string) => void;
	// How long this route may hold a turn open waiting for a rate-limit window; defaults to waiting on, six-hour ceiling.
	rateLimit?: RateLimitWait;
	// Resolve the attachment service per request; absent means image requests fail loudly.
	resolveAttachments?: () => AttachmentStore | undefined;
	// Resolve the filesystem's host-path mapping per request, so offloaded images keep a readable path.
	resolveHostPathMapper?: () => HostPathMapper | undefined;
	// Durable catalog store seeding capability metadata across restarts.
	catalogStore?: CatalogPersistence;
	onCatalogChanged?: () => void;
	accountCatalogStore?: (account: string) => CatalogPersistence;

	// Per-model default reasoning effort override (the Settings page's picker).
	// Returns the user-configured default for one model, or undefined to follow
	// the provider's own default.
	defaultEffortOf?: (model: string) => string | undefined;
	// Resolves the Claude Code version to present (npm-backed); absent means the local floor.
	resolveCliVersion?: () => Promise<string>;
	// Lifetime of the request's cache breakpoints; absent means Anthropic's five-minute default.
	promptCacheTtl?: PromptCacheTtl;

	// The user's Settings-page choice, read per request so a save applies to
	// the next turn without a restart; undefined falls back to `promptCacheTtl`.
	promptCacheTtlOverride?: () => PromptCacheTtl | undefined;

	// Tool-name patterns sent with `defer_loading: true`, with the server-side
	// tool search tool added. Empty or absent keeps the request body exactly as
	// it was before this option existed. A function so a caller may supply a live
	// value; `apply` passes the configured list, which changes with a config reload.
	deferToolPatterns?: () => readonly string[];
}

/**
 * Provider routes this plugin can serve.
 */
export type ProviderId =
	| "codex"
	| "claude"
	| "grok"
	| "copilot"
	| "antigravity";

/**
 * Every provider route, in display order.
 */
export const PROVIDER_IDS: readonly ProviderId[] = [
	"codex",
	"claude",
	"grok",
	"copilot",
	"antigravity",
];

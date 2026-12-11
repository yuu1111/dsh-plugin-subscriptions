/**
 * このプラグインが提供できるプロバイダールート
 */
export type ProviderId =
	| "codex"
	| "claude"
	| "grok"
	| "copilot"
	| "antigravity";

/**
 * 全プロバイダールートの表示順の一覧
 */
export const PROVIDER_IDS: readonly ProviderId[] = [
	"codex",
	"claude",
	"grok",
	"copilot",
	"antigravity",
];

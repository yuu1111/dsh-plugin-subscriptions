/**
 * このプラグインが提供できるプロバイダールート
 */
export type ProviderId =
	| "codex"
	| "claude"
	| "grok"
	| "copilot"
	| "antigravity"
	| "kimi"
	| "glm"
	| "qwen"
	| "google-ai-ultra";

/**
 * 全プロバイダールートの表示順の一覧
 */
export const PROVIDER_IDS: readonly ProviderId[] = [
	"codex",
	"claude",
	"grok",
	"copilot",
	"antigravity",
	"kimi",
	"glm",
	"qwen",
	"google-ai-ultra",
];

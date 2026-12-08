/**
 * OAuth のクライアント ID
 */
export const CLAUDE_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";

/**
 * OAuth の認可エンドポイント
 */
export const CLAUDE_AUTHORIZE_URL = "https://claude.ai/oauth/authorize";

/**
 * OAuth のトークンエンドポイント
 */
export const CLAUDE_TOKEN_URL = "https://claude.ai/v1/oauth/token";

/**
 * メッセージ API のエンドポイント
 */
export const CLAUDE_API_URL = "https://api.anthropic.com/v1/messages?beta=true";

/**
 * プロフィール取得のエンドポイント
 */
export const CLAUDE_PROFILE_URL = "https://api.anthropic.com/api/oauth/profile";

/**
 * モデル一覧のエンドポイント
 */
export const CLAUDE_MODELS_URL =
	"https://api.anthropic.com/v1/models?beta=true";

/**
 * OAuth で要求するスコープ
 */
export const CLAUDE_SCOPE =
	"org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload";

/**
 * OAuth コールバックのパス
 */
export const CLAUDE_CALLBACK_PATH = "/callback";
// Fallbacks only when discovery is unavailable or the model omits its limits.

/**
 * モデルが上限を公開しないときのコンテキストウィンドウ
 */
export const CLAUDE_CONTEXT_WINDOW = 200_000;

/**
 * モデルが上限を公開しないときの最大出力トークン数
 */
export const CLAUDE_DEFAULT_MAX_TOKENS = 32_000;

/**
 * Refresh when the access token has less than this much life left.
 */
export const CLAUDE_PREEMPT_MS = 5 * 60_000;

/**
 * beta ヘッダーのフォールバック値
 */
export const CLAUDE_BETA_FALLBACK = [
	"claude-code-20250219",
	"oauth-2025-04-20",
	"interleaved-thinking-2025-05-14",
	"context-management-2025-06-27",
	"effort-2025-11-24",
	"compact-2026-01-12",
	"files-api-2025-04-14",
].join(",");

/**
 * 使用量取得のエンドポイント
 */
export const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";

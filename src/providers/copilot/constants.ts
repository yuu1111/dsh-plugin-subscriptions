/**
 * Client id of the VS Code Copilot Chat GitHub App (pi-mono and
 * copilot2api-go use the same value): the app is pre-authorized for the
 * Copilot internal token exchange, a self-registered OAuth App is not.
 */
export const COPILOT_CLIENT_ID = "Iv1.b507a08c87ecfe98";

/**
 * GitHub のデバイスコード発行エンドポイント
 */
export const COPILOT_DEVICE_CODE_URL = "https://github.com/login/device/code";

/**
 * GitHub のデバイストークン取得エンドポイント
 */
export const COPILOT_DEVICE_TOKEN_URL =
	"https://github.com/login/oauth/access_token";

/**
 * Copilot の内部トークン交換エンドポイント
 */
export const COPILOT_TOKEN_URL =
	"https://api.github.com/copilot_internal/v2/token";

/**
 * GitHub のユーザー情報エンドポイント
 */
export const GITHUB_USER_URL = "https://api.github.com/user";

/**
 * Copilot のチャット補完エンドポイント
 */
export const COPILOT_API_URL = "https://api.githubcopilot.com/chat/completions";

/**
 * Responses endpoint for models whose catalog entry only lists `/responses`.
 */
export const COPILOT_RESPONSES_URL = "https://api.githubcopilot.com/responses";

/**
 * Copilot のモデル一覧エンドポイント
 */
export const COPILOT_MODELS_URL = "https://api.githubcopilot.com/models";

/**
 * GitHub のデバイスフローで要求するスコープ
 */
export const COPILOT_SCOPE = "read:user";

/**
 * モデルの上限が不明なときに使うコンテキストウィンドウ
 */
export const COPILOT_CONTEXT_WINDOW = 128_000;

/**
 * モデルの上限が不明なときに使う最大出力トークン数
 */
export const COPILOT_DEFAULT_MAX_TOKENS = 16_000;

/**
 * Refresh when the Copilot API token has less than this much life left.
 */
export const COPILOT_PREEMPT_MS = 5 * 60_000;

/**
 * The VS Code update feed answers a JSON array of version strings, latest
 * stable first. The Copilot API rejects requests whose Editor-Version is too
 * old with `401 IDE token expired`, so the version is resolved live (cached
 * for a day) instead of hardcoded — a stale hardcode bricks every request.
 */
export const VSCODE_RELEASES_URL =
	"https://update.code.visualstudio.com/api/releases/stable";

/**
 * Last-known-good VS Code version when the feed is unreachable.
 */
export const FALLBACK_VSCODE_VERSION = "1.107.0";

/**
 * Text marking a repaired tool output as an unknown outcome; the model must verify before retrying.
 */
export const COPILOT_UNKNOWN_TOOL_OUTCOME =
	"The tool call has no recorded result. Its outcome is unknown; verify external state before retrying any operation that may have side effects.";

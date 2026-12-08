/**
 * Codex OAuth のクライアント ID
 */
export const CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";

/**
 * Codex OAuth の認可エンドポイント
 */
export const CODEX_AUTHORIZE_URL = "https://auth.openai.com/oauth/authorize";

/**
 * Codex OAuth のトークンエンドポイント
 */
export const CODEX_TOKEN_URL = "https://auth.openai.com/oauth/token";

/**
 * Codex Responses API のエンドポイント
 */
export const CODEX_API_URL = "https://chatgpt.com/backend-api/codex/responses";

/**
 * Refresh when the access token has less than this much life left.
 */
export const CODEX_PREEMPT_MS = 5 * 60_000;

/**
 * Fast tier (the codex CLI's "fast mode"): the Responses `service_tier` wire
 * value for priority processing, mirroring codex-rs
 * `ServiceTier::Fast.request_value()`. The legacy catalog spelling is the
 * `additional_speed_tiers` entry "fast".
 */
export const CODEX_FAST_SERVICE_TIER = "priority";

// One session's speed choice: standard routing or the fast (priority) tier.

/**
 * Codex 使用量エンドポイント
 */
export const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";

/**
 * Codex レート制限リセットクレジットのエンドポイント
 */
export const CODEX_RESET_CREDITS_URL =
	"https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";

/**
 * Codex モデル一覧エンドポイント
 */
export const CODEX_MODELS_URL = "https://chatgpt.com/backend-api/codex/models";

/**
 * Client version sent on the /models catalog request. The backend gates the
 * visible model list by client version. Verified 2026-09-05: the same account
 * omitted GPT-6 Astra at 0.147.0 and listed it at stable CLI 0.153.4. This is
 * not an entitlement guarantee; the server remains authoritative.
 */
export const CODEX_CLIENT_VERSION = "0.153.4";

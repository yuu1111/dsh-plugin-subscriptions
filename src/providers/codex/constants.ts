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
 * アクセストークンの残り有効期間がこの値を下回ったら更新する
 */
export const CODEX_PREEMPT_MS = 5 * 60_000;

/**
 * 高速ティア（Codex CLI の "fast mode"）
 *
 * Responses の `service_tier` で優先処理を指定する値で、
 * codex-rs の `ServiceTier::Fast.request_value()` に従う
 *
 * 旧カタログでは `additional_speed_tiers` の "fast" がこれに対応する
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
 * /models カタログのリクエストで送るクライアントバージョン
 *
 * バックエンドはこの値で表示対象のモデルを切り替える
 * 2026-09-05 の確認では、同じアカウントで 0.147.0 のときは GPT-6 Astra が表示されず、安定版 CLI 0.153.4 では表示された
 * このバージョンでアクセス権が保証されるわけではなく、最終的な判断はサーバーが行う
 */
export const CODEX_CLIENT_VERSION = "0.153.4";

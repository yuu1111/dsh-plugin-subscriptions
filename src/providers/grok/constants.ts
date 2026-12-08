/**
 * xAI の OAuth クライアント ID
 */
export const GROK_CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828";

/**
 * xAI の OIDC ディスカバリー URL
 */
export const GROK_DISCOVERY_URL =
	"https://auth.x.ai/.well-known/openid-configuration";

/**
 * xAI の Responses API の URL
 */
export const GROK_API_URL = "https://api.x.ai/v1/responses";

/**
 * OAuth フローで要求するスコープ
 */
export const GROK_SCOPE =
	"openid profile email offline_access grok-cli:access api:access";

/**
 * OAuth コールバックのパス
 */
export const GROK_CALLBACK_PATH = "/callback";

/**
 * 既定のコンテキストウィンドウのトークン数
 */
export const GROK_CONTEXT_WINDOW = 256_000;

/**
 * 既定の最大出力トークン数
 */
export const GROK_DEFAULT_MAX_TOKENS = 32_000;

/**
 * Refresh when the access token has less than this much life left.
 */
export const GROK_PREEMPT_MS = 2 * 60_000;

/**
 * The Grok Build CLI chat proxy's billing endpoint (the source of the CLI's
 * `/usage` "Usage limit" panel; see xai-org/grok-build
 * `extensions/billing.rs`). Forwards to the backend `GetGrokCreditsConfig`.
 */
export const GROK_BILLING_URL =
	"https://cli-chat-proxy.grok.com/v1/billing?format=credits";

/**
 * xAI のモデル一覧エンドポイントの URL
 */
export const GROK_MODELS_URL = "https://api.x.ai/v1/models";

/**
 * The Grok Build CLI chat proxy's model catalog — the only grok endpoint that
 * advertises reasoning capability. The `api.x.ai/v1/models` and
 * `/v1/language-models` payloads carry pricing, context, and aliases only, so
 * effort metadata must come from here (the same source the official CLI's
 * picker uses).
 */
export const GROK_CLI_MODELS_URL = "https://cli-chat-proxy.grok.com/v1/models";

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
 * アクセストークンの残り有効期間がこの値を下回ったら更新する
 */
export const GROK_PREEMPT_MS = 2 * 60_000;

/**
 * Grok Build CLI のチャットプロキシにある課金エンドポイント
 */
export const GROK_BILLING_URL =
	"https://cli-chat-proxy.grok.com/v1/billing?format=credits";

/**
 * xAI のモデル一覧エンドポイントの URL
 */
export const GROK_MODELS_URL = "https://api.x.ai/v1/models";

/**
 * Grok Build CLI のチャットプロキシにあるモデルカタログ
 */
export const GROK_CLI_MODELS_URL = "https://cli-chat-proxy.grok.com/v1/models";

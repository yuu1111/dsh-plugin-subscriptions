/**
 * VS Code Copilot Chat の GitHub App のクライアント ID（pi-mono と copilot2api-go も同じ値を使う）
 * このアプリには Copilot の内部トークンを交換する権限があらかじめあるが、独自に登録した OAuth App にはない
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
 * カタログに `/responses` のみを掲載するモデル向けの Responses エンドポイント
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
 * Copilot API トークンの残り有効期間がこの値を下回ったら更新する
 */
export const COPILOT_PREEMPT_MS = 5 * 60_000;

/**
 * VS Code の更新フィードは、最新の安定版を先頭に、バージョン文字列の JSON 配列を返す
 * Editor-Version が古すぎると Copilot API が `401 IDE token expired` でリクエストを拒否する
 * 固定値が古くなるとすべてのリクエストが失敗するため、フィードから取得して 1 日間キャッシュする
 */
export const VSCODE_RELEASES_URL =
	"https://update.code.visualstudio.com/api/releases/stable";

/**
 * 更新フィードに接続できないときに使う、動作確認済みの最新 VS Code バージョン
 */
export const FALLBACK_VSCODE_VERSION = "1.107.0";

/**
 * 補ったツール出力の結果が不明であることを示す文言
 *
 * モデルは再試行の前に結果を確認する必要がある
 */
export const COPILOT_UNKNOWN_TOOL_OUTCOME =
	"The tool call has no recorded result. Its outcome is unknown; verify external state before retrying any operation that may have side effects.";

import type { ImageAttachmentRef } from "@deepseek-ai/dsh-attachment";
import type { RpcResult } from "../core/compat.js";
import type { ProviderId } from "../core/provider-id.js";
import type {
	ProxyConfigView,
	ProxyDraft,
	ProxyInput,
	ProxyTestResult,
} from "../core/proxy-types.js";
import type { SpeedTier } from "../core/speed-tier.js";
import type { ProviderUsage } from "../core/usage-types.js";
import type { CliVersion } from "../providers/base/npm-cli-version.js";

/**
 * ホストによる完全一致の Fetch ルートの認証後に使う、内部のエンドポイントディスパッチャー
 */
export type SubscriptionsRpcHandler = (
	endpoint: string,
	payload: unknown,
	signal: AbortSignal,
) => Promise<RpcResult<unknown>>;

/**
 * 共有の `/api` チャネルにおけるエンドポイント名のプレフィックス
 *
 * エンドポイント `status` の提供先は `/api/subscriptions-auth.status`
 * ブラウザー側では `rpc.call('/api', 'subscriptions-auth.status', payload)` を呼び出す
 */
export const SUBSCRIPTIONS_AUTH_PREFIX = "subscriptions-auth.";

/**
 * {@link dispatch} が応答する全エンドポイント
 *
 * それぞれに完全一致の Fetch ルートを 1 つ割り当てる
 * ルートテーブルと switch 文の対応がずれないように、一覧を 1 か所で定義する
 */
export const SUBSCRIPTIONS_AUTH_ENDPOINTS = [
	"providerSettings",
	"setProviderSettings",
	"setProviderEnabled",
	"status",
	"login",
	"manual",
	"cancel",
	"logout",
	"setDefault",
	"usage",
	"image",
	"video",
	"prepareReset",
	"consumeReset",
	"speed",
	"setSpeed",
	"proxyGet",
	"proxySet",
	"proxyTest",
	"modelDefaults",
	"setModelDefault",
	"usageDashboard",
	"accountUsage",
	"clearUsageHistory",
] as const;

/**
 * `image` エンドポイントが返す、デコード済みの画像バイト列
 */
export interface ImageBytesResult {
	mediaType: string;
	dataBase64: string;
}

/**
 * `video` エンドポイントが返す、デコード済みの動画バイト列
 */
export interface VideoBytesResult {
	mediaType: string;
	dataBase64: string;
}

/**
 * `speed` エンドポイントの値
 *
 * セッションで選択した速度と表示対象の一覧
 */
export interface SpeedState {
	// Explicit session speed, or the subagent's model default when supplied.
	tier: SpeedTier;
	// Codex model ids whose catalog advertises a fast tier.
	fastModels: string[];
}

/**
 * セッションごとの上書き設定と、永続化したサブエージェントの既定モデル
 */
export interface SpeedController {
	// Pass the current Codex model to resolve a subagent's default speed.
	speed(sessionId: string, model?: string): Promise<SpeedState>;
	// Set the session override and remember it for this model across restarts when supplied.
	setSpeed(sessionId: string, tier: SpeedTier, model?: string): Promise<void>;
}

/**
 * 設定ページに表示する、ログイン済みアカウント 1 件の情報
 */
export interface AccountStatus {
	// Stable account key (store identity).
	key: string;
	// Display identity (email / login), when known.
	account?: string;
	// Epoch milliseconds at which the stored access token expires.
	expiresAt?: number;
	// Plan name the session carries (codex planType / claude subscriptionType), when known.
	plan?: string;
	// Whether direct (non-pool) routes serve this account.
	isDefault: boolean;
}

/**
 * 設定ページに表示する、プロバイダー 1 件のログイン状態
 */
export interface ProviderStatus {
	// Saved picker visibility, attached by the status RPC from local preferences.
	visibleModels?: string[];
	displayName?: string;
	// False when the provider is disabled by default and requires manual opt-in.
	enabled?: boolean;
	// Whether a login attempt is currently waiting for its code.
	busy: boolean;
	// Logged-in accounts, default first.
	accounts: AccountStatus[];
	// The last login error, shown until the next success.
	detail?: string;
	// The CLI version this route presents (Codex, Claude), and where it came from.
	clientVersion?: CliVersion;
}

/**
 * Claude のログインで認証情報を取得する方法（ほかのプロバイダーでは無視する）
 */
export type LoginMethod = "oauth" | "keychain";

/**
 * `proxyGet/proxySet/proxyTest` エンドポイントが提供するプロキシ設定操作
 */
export interface ProxyConfigController {
	// Current proxy configuration (secrets omitted).
	get(): Promise<ProxyConfigView>;
	// Validate, persist, and apply one config.
	set(input: ProxyInput): Promise<ProxyConfigView>;
	// Probe one destination through the draft (unsaved) or stored proxy.
	test(payload: { url?: string; proxy?: ProxyDraft }): Promise<ProxyTestResult>;
}

/**
 * 設定ページに表示する、モデル 1 件の既定 effort 選択欄の状態
 */
export interface ModelDefaultView {
	// Wire model id.
	id: string;
	// Human-readable display name.
	name: string;
	// Advertised effort levels, in catalog order (empty when the model has no reasoning).
	efforts: { id: string; name: string }[];
	// The user-configured default effort, when set.
	configured?: string;
}

/**
 * プロバイダー 1 件の既定 effort 選択欄の状態
 */
export interface ModelDefaultsCatalog {
	// The subscription provider route.
	provider: ProviderId;
	// Models the picker can configure, in catalog order.
	models: ModelDefaultView[];
}

/**
 * providerSettings/setProviderSettings が提供する、プロバイダーとアカウントの設定操作
 */
export interface ProviderSettingsController {
	// Local preferences only: status must not fetch a model catalog.
	displayName?(provider: ProviderId): string | undefined;
	// Local picker selection, without triggering model discovery.
	visibleModels?(provider: ProviderId): string[] | undefined;
	// Local opt-in gate (Antigravity defaults to false).
	enabled?(provider: ProviderId): boolean;
	// Persist only the opt-in gate without overwriting other provider settings.
	setEnabled?(provider: ProviderId, enabled: boolean): Promise<void>;
	get(provider: ProviderId, force: boolean): Promise<unknown>;
	set(provider: ProviderId, settings: unknown): Promise<void>;
}

/**
 * モデルごとの既定 effort を扱う Settings 向けコントローラー
 */
export interface ModelDefaultsController {
	// Per-provider picker state for the Settings page.
	catalog(force?: boolean): Promise<ModelDefaultsCatalog[]>;
	// Set one model's configured default effort; undefined clears the override.
	set(
		provider: ProviderId,
		model: string,
		effort: string | undefined,
	): Promise<void>;
}

/**
 * RPC ハンドラーが委譲する、プロバイダーに依存しない認証操作
 */
export interface AuthController {
	prepareReset?(account: string, signal: AbortSignal): Promise<unknown>;
	consumeReset?(
		account: string,
		ticket: string,
		signal: AbortSignal,
	): Promise<void>;
	// Current status of one provider.
	status(provider: ProviderId): Promise<ProviderStatus>;

	// Start a background login attempt.
	// @param provider - the provider route.
	// @param method - Claude only: force the OAuth browser flow or the Claude
	//   Code credential import; omitted keeps the auto behavior (import when
	//   available, else OAuth).
	// @returns the authorize URL for the user's browser; device-flow providers
	//   (copilot) also return the `userCode` the user types at that URL.
	// @throws when an attempt is already running for this provider.
	login(
		provider: ProviderId,
		method?: LoginMethod,
	): Promise<{ authorizeUrl: string; userCode?: string }>;

	// Feed a pasted callback URL or bare code into the pending attempt.
	// @throws when no attempt is pending or the input is unusable.
	manual(provider: ProviderId, input: string): Promise<void>;
	// Abort the pending attempt; a no-op when none is pending.
	cancel(provider: ProviderId): Promise<void>;
	// Delete one account's stored session.
	logout(provider: ProviderId, account: string): Promise<void>;
	// Pin the account direct (non-pool) routes serve.
	setDefault(provider: ProviderId, account: string): Promise<void>;

	// Current subscription usage of one account.
	// @param signal - caller cancellation from the RPC transport.
	// @param force - bypass a fresh cached snapshot for an honest re-check
	//   (the manual Refresh button); a live failure cooldown still applies.
	// @returns `{ supported: false }` when the provider has no usage endpoint.
	// @throws when logged out or the usage lookup fails.
	usage(
		provider: ProviderId,
		account: string,
		signal: AbortSignal,
		force?: boolean,
	): Promise<ProviderUsage>;

	// Read one image attachment's bytes for inline display.
	// @param ref - the full durable reference (`readImage` verifies against it).
	// @param signal - caller cancellation from the RPC transport.
	// @returns the media type and base64-encoded bytes.
	// @throws when no attachment service is mounted or the read fails.
	readImage(
		ref: ImageAttachmentRef,
		signal: AbortSignal,
	): Promise<ImageBytesResult>;

	// Read one generated video's bytes for inline playback.
	// @param name - bare MP4 file name inside the plugin's videos directory
	//   (validated against {@link VIDEO_NAME_PATTERN}; never a path).
	// @param signal - caller cancellation from the RPC transport.
	// @returns the media type and base64-encoded bytes.
	// @throws when the file does not exist or cannot be read.
	readVideo(name: string, signal: AbortSignal): Promise<VideoBytesResult>;
}

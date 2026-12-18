import type { ImageAttachmentRef } from "@deepseek-ai/dsh-attachment";
import type { ConnectionRpcResult } from "@deepseek-ai/dsh-client-connection";
import type { ResetConsumeOutcome } from "../core/codex-reset.js";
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
) => Promise<ConnectionRpcResult<unknown>>;

/**
 * 共有の `/api` チャネルにおけるエンドポイント名のプレフィックス
 */
export const SUBSCRIPTIONS_AUTH_PREFIX = "subscriptions-auth.";

/**
 * {@link dispatch} が応答する全エンドポイント
 */
export const SUBSCRIPTIONS_AUTH_ENDPOINTS = [
	"providerSettings",
	"setProviderSettings",
	"setProviderEnabled",
	"codexNativeCompaction",
	"status",
	"login",
	"qwenConsoleLogin",
	"manual",
	"cancel",
	"logout",
	"revokeGoogleGrant",
	"setDefault",
	"usage",
	"image",
	"video",
	"prepareReset",
	"consumeReset",
	"speed",
	"setSpeed",
	"setPoolCooldown",
	"googleOAuthGet",
	"googleOAuthSet",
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
 */
export interface SpeedState {
	tier: SpeedTier;
	fastModels: string[];
}

/**
 * セッションごとの上書き設定と、永続化したサブエージェントの既定モデル
 */
export interface SpeedController {
	speed(sessionId: string, model?: string): Promise<SpeedState>;
	setSpeed(sessionId: string, tier: SpeedTier, model?: string): Promise<void>;
}

export interface PoolCooldownController {
	get(): boolean;
	set(enabled: boolean): Promise<void>;
}

/**
 * 設定ページに表示する、ログイン済みアカウント 1 件の情報
 */
export interface AccountStatus {
	key: string;
	account?: string;
	expiresAt?: number;
	plan?: string;
	isDefault: boolean;
}

/**
 * 設定ページに表示する、プロバイダー 1 件のログイン状態
 */
export interface ProviderStatus {
	glmStation?: "bigmodel" | "zai";
	visibleModels?: string[];
	displayName?: string;
	enabled?: boolean;
	busy: boolean;
	accounts: AccountStatus[];
	detail?: string;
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
	get(): Promise<ProxyConfigView>;
	set(input: ProxyInput): Promise<ProxyConfigView>;
	test(payload: { url?: string; proxy?: ProxyDraft }): Promise<ProxyTestResult>;
}

/**
 * 設定ページに表示する、モデル 1 件の既定 effort 選択欄の状態
 */
export interface ModelDefaultView {
	id: string;
	name: string;
	efforts: { id: string; name: string }[];
	configured?: string;
}

/**
 * プロバイダー 1 件の既定 effort 選択欄の状態
 */
export interface ModelDefaultsCatalog {
	provider: ProviderId;
	models: ModelDefaultView[];
}

/**
 * providerSettings/setProviderSettings が提供する、プロバイダーとアカウントの設定操作
 */
export interface ProviderSettingsController {
	codexNativeCompaction?(enabled?: boolean): Promise<{ enabled: boolean }>;
	displayName(provider: ProviderId): string | undefined;
	visibleModels(provider: ProviderId): string[] | undefined;
	enabled(provider: ProviderId): boolean;
	setEnabled(provider: ProviderId, enabled: boolean): Promise<void>;
	get(provider: ProviderId, force: boolean): Promise<unknown>;
	set(provider: ProviderId, settings: unknown): Promise<void>;
}

/**
 * モデルごとの既定 effort を扱う Settings 向けコントローラー
 */
export interface ModelDefaultsController {
	catalog(force: boolean): Promise<ModelDefaultsCatalog[]>;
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
	providerAvailable?(provider: ProviderId): boolean;
	prepareReset(account: string, signal: AbortSignal): Promise<unknown>;
	consumeReset(
		account: string,
		ticket: string,
		signal: AbortSignal,
	): Promise<ResetConsumeOutcome>;
	status(provider: ProviderId): Promise<ProviderStatus>;

	login(
		provider: ProviderId,
		method: LoginMethod | undefined,
		input?: string,
	): Promise<{ authorizeUrl: string; userCode?: string }>;

	qwenConsoleLogin?(account: string): Promise<{ authorizeUrl: string }>;
	manual(provider: ProviderId, input: string): Promise<void>;
	cancel(provider: ProviderId): Promise<void>;
	logout(provider: ProviderId, account: string): Promise<void>;
	revokeGoogleGrant?(account: string, signal: AbortSignal): Promise<void>;
	setDefault(provider: ProviderId, account: string): Promise<void>;

	usage(
		provider: ProviderId,
		account: string,
		signal: AbortSignal,
		force: boolean,
		badge?: boolean,
	): Promise<ProviderUsage>;

	readImage(
		ref: ImageAttachmentRef,
		signal: AbortSignal,
	): Promise<ImageBytesResult>;

	readVideo(name: string, signal: AbortSignal): Promise<VideoBytesResult>;
}

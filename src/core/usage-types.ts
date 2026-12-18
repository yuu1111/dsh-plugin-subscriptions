/**
 * プロバイダーの使用量エンドポイントが報告するレート制限枠 1 件
 */
export interface UsageWindow {
	kind: "session" | "weekly" | "other";
	scope?: string;
	label?: string;
	usedPercent: number;
	durationMs?: number;
	resetsAt?: number;
}

/**
 * ChatGPT の非公開バックエンド API が返す、蓄積済みの Codex リセットクレジット 1 件
 */
export interface ResetCredit {
	id?: string;
	grantedAt?: number;
	expiresAt?: number;
}

/**
 * プロバイダーが報告するクレジットまたは通貨の残高
 */
export interface CreditBalance {
	hasCredits: boolean;
	unlimited: boolean;
	balance?: string;
	unit?: string;
	currency?: string;
	overageLimitReached?: boolean;
}

/**
 * `usage` RPC エンドポイントが返す、プロバイダー 1 件のサブスクリプション使用量
 */
export interface ProviderUsage {
	fetchedAt?: number;
	staleAt?: number;
	stale?: boolean;
	refreshFailed?: boolean;
	retryAt?: number;
	supported: boolean;
	windows?: UsageWindow[];
	plan?: string;
	credits?: CreditBalance;
	resetCredits?: ResetCredit[];
	resetCreditsError?: string;
}

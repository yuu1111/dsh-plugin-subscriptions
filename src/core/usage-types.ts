/**
 * プロバイダーの使用量エンドポイントが報告するレート制限枠 1 件
 */
export interface UsageWindow {
	kind: "session" | "weekly" | "other";
	scope?: string;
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
 * `wham/usage` が返す、購入した Codex クレジットの残高
 *
 * {@link ResetCredit} とは異なり、消費できる残高であり、制限枠をリセットするカードではない
 */
export interface CreditBalance {
	hasCredits: boolean;
	unlimited: boolean;
	balance?: string;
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

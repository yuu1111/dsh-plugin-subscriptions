/**
 * プロバイダーの使用量エンドポイントが報告するレート制限枠 1 件
 */
export interface UsageWindow {
	// Window kind: `session` for the short rolling window, `weekly` for the 7-day one.
	kind: "session" | "weekly" | "other";
	// Model scope for model-specific windows (e.g. `Opus`), when the provider names one.
	scope?: string;
	// Percent of the window already consumed (0–100).
	usedPercent: number;
	// Total window length when known from provider telemetry (not time left until reset).
	durationMs?: number;
	// Epoch milliseconds at which the window resets, when the provider discloses it.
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
	// Backend flag that a spendable balance exists.
	hasCredits: boolean;
	// True when the backend reports an uncapped credit balance.
	unlimited: boolean;
	// Remaining balance as reported (decimal string). Absent when undisclosed.
	balance?: string;
	// True when the backend says credit spending itself is blocked.
	overageLimitReached?: boolean;
}

/**
 * `usage` RPC エンドポイントが返す、プロバイダー 1 件のサブスクリプション使用量
 */
export interface ProviderUsage {
	// Display-only telemetry; does not affect routing or cooldown decisions.
	fetchedAt?: number;
	staleAt?: number;
	stale?: boolean;
	refreshFailed?: boolean;
	retryAt?: number;

	// False when the provider has no usage endpoint (grok); windows are absent then.
	supported: boolean;
	// Usage windows in display order.
	windows?: UsageWindow[];
	// Plan name the usage endpoint reported, when present.
	plan?: string;
	// Remaining purchased Codex credits, when `wham/usage` discloses them.
	credits?: CreditBalance;
	// Available banked Codex full resets, when the backend discloses them.
	resetCredits?: ResetCredit[];
	// Optional reset lookup failure; ordinary usage remains usable.
	resetCreditsError?: string;
}

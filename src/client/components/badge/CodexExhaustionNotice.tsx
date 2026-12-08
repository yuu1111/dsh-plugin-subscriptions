import type { SubscriptionsKey } from "../../i18n/locales.js";
import type {
	AccountUsageDisplay,
	ProviderUsageDisplay,
} from "../../lib/usage-badge-types.js";

/** Display-only warning; does not infer model eligibility or uncached accounts. */
function accountWindowExhausted(account: AccountUsageDisplay): boolean {
	return account.windows.some(
		(window) =>
			window.scope === undefined &&
			Number.isFinite(window.usedPercent) &&
			window.usedPercent >= 100,
	);
}

/**
 * True when the displayed snapshot still has spendable Codex credits.
 *
 * @param account - 表示中のアカウント使用状況
 * @returns 使えるクレジットが残っていれば true
 */
function accountHasSpendableCredits(account: AccountUsageDisplay): boolean {
	const credits = account.usage?.credits;
	if (credits === undefined || credits.overageLimitReached === true) {
		return false;
	}
	if (credits.unlimited) {
		return true;
	}
	if (credits.balance !== undefined) {
		const balance = Number(credits.balance);
		return Number.isFinite(balance) && balance > 0;
	}
	return credits.hasCredits;
}

/**
 * Codex の全アカウントが枯渇したときに案内を出すコンポーネント
 */
export function CodexExhaustionNotice({
	display,
	translate,
}: {
	display: ProviderUsageDisplay;
	translate: (key: SubscriptionsKey) => string;
}) {
	if (
		display.provider !== "codex" ||
		display.accounts.length === 0 ||
		!display.accounts.every(accountWindowExhausted)
	) {
		return null;
	}
	const key = display.accounts.some(accountHasSpendableCredits)
		? "usageBadgeCodexCreditsFallback"
		: "usageBadgeAllCodexExhausted";
	return <p role="status">{translate(key)}</p>;
}

import {
	hasValidResetCreditId,
	resetEligibility,
	selectResetCredit,
} from "../../../core/codex-reset.js";
import type { ProviderUsage } from "../../types.js";

type ResetUsage = Pick<
	ProviderUsage,
	| "plan"
	| "stale"
	| "staleAt"
	| "refreshFailed"
	| "windows"
	| "resetCredits"
	| "resetCreditsError"
>;

export function resetActionBlock(usage: ResetUsage) {
	if (usage.resetCreditsError !== undefined) {
		return "resetUseRefresh";
	}
	const now = Date.now();
	const credit = selectResetCredit(usage.resetCredits, now);
	const eligibility = resetEligibility(usage, credit, now);
	if (eligibility === "unknownPlan") {
		return "resetUseUnknownPlan";
	}
	if (eligibility === "stale") {
		return "resetUseRefresh";
	}
	if (eligibility === "guard") {
		return "resetUseGuard";
	}
	if (!usage.resetCredits?.some(hasValidResetCreditId)) {
		return "resetUseRestart";
	}
	return credit ? undefined : "resetUseRefresh";
}

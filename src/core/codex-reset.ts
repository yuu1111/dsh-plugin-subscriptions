import { WINDOW_LENGTH_MS } from "../usage/constants.js";
import type { ProviderUsage, ResetCredit, UsageWindow } from "./usage-types.js";

const MIN_PERCENT = 80;
const EXPIRING_SOON_MS = 3 * 24 * 60 * 60_000;

type PlanGroup = "plusBusiness" | "pro" | "go";
type Basis = "weekly" | "sessionExhausted" | "monthly";
type ResetUsage = Pick<
	ProviderUsage,
	"plan" | "stale" | "staleAt" | "refreshFailed" | "windows"
>;
export type ResetConsumeOutcome = "reset" | "nothing_to_reset";

export interface ResetOffer {
	planGroup: PlanGroup;
	basis: Basis;
	weeklyUsedPercent?: number;
	sessionUsedPercent?: number;
	monthlyUsedPercent?: number;
}

export interface ResetConfirmation extends ResetOffer {
	ticket: string;
	expiresAt: number;
	creditExpiresAt?: number;
}

function resetPlanGroup(plan: string | undefined): PlanGroup | undefined {
	const key = plan
		?.trim()
		.toLowerCase()
		.replace(/[\s_-]+/g, "");
	if (
		key === "plus" ||
		key === "team" ||
		key === "business" ||
		key === "businessstandard"
	) {
		return "plusBusiness";
	}
	if (
		key === "pro" ||
		key === "prolite" ||
		key === "promax" ||
		key === "pro100" ||
		key === "pro200" ||
		key === "pro500"
	) {
		return "pro";
	}
	return key === "go" ? "go" : undefined;
}

export function hasValidResetCreditId(
	credit: ResetCredit,
): credit is ResetCredit & { id: string } {
	return typeof credit.id === "string" && credit.id.trim().length > 0;
}

export function resetCreditUnexpired(
	credit: ResetCredit,
	now: number,
): boolean {
	return (
		credit.expiresAt === undefined ||
		(Number.isFinite(credit.expiresAt) && credit.expiresAt > now)
	);
}

export function selectResetCredit(
	credits: readonly ResetCredit[] | undefined,
	now: number,
): (ResetCredit & { id: string }) | undefined {
	let best: (ResetCredit & { id: string }) | undefined;
	for (const credit of credits ?? []) {
		if (!hasValidResetCreditId(credit) || !resetCreditUnexpired(credit, now)) {
			continue;
		}
		if (
			!best ||
			(credit.expiresAt ?? Infinity) < (best.expiresAt ?? Infinity)
		) {
			best = credit;
		}
	}
	return best;
}

function isMonthlyWindow(window: UsageWindow): boolean {
	return (
		window.kind === "other" &&
		window.durationMs !== undefined &&
		window.durationMs >= WINDOW_LENGTH_MS.monthlyMin &&
		window.durationMs <= WINDOW_LENGTH_MS.monthlyMax
	);
}

function expiresSoon(credit: ResetCredit | undefined, now: number): boolean {
	return (
		credit !== undefined &&
		hasValidResetCreditId(credit) &&
		credit.expiresAt !== undefined &&
		resetCreditUnexpired(credit, now) &&
		credit.expiresAt - now <= EXPIRING_SOON_MS
	);
}

function coveredPercents(
	usage: ResetUsage,
	planGroup: PlanGroup,
	now: number,
): Omit<ResetOffer, "planGroup" | "basis"> {
	const percent = (matches: (window: UsageWindow) => boolean) =>
		usage.windows?.find(
			(window) =>
				window.scope === undefined &&
				matches(window) &&
				Number.isFinite(window.usedPercent) &&
				window.usedPercent >= 0 &&
				window.usedPercent <= 100 &&
				window.resetsAt !== undefined &&
				Number.isFinite(window.resetsAt) &&
				window.resetsAt > now,
		)?.usedPercent;
	const weekly =
		planGroup === "go" ? undefined : percent((w) => w.kind === "weekly");
	const session =
		planGroup === "plusBusiness"
			? percent((w) => w.kind === "session")
			: undefined;
	const monthly = planGroup === "go" ? percent(isMonthlyWindow) : undefined;
	return {
		...(weekly === undefined ? {} : { weeklyUsedPercent: weekly }),
		...(session === undefined ? {} : { sessionUsedPercent: session }),
		...(monthly === undefined ? {} : { monthlyUsedPercent: monthly }),
	};
}

function isStaleUsage(usage: ResetUsage, now: number): boolean {
	return (
		usage.stale === true ||
		usage.refreshFailed === true ||
		(usage.staleAt !== undefined && now >= usage.staleAt)
	);
}

export function resetEligibility(
	usage: ResetUsage,
	credit: ResetCredit | undefined,
	now: number,
): ResetOffer | "stale" | "guard" | "unknownPlan" {
	if (!usage.windows?.length || isStaleUsage(usage, now)) {
		return "stale";
	}
	const planGroup = resetPlanGroup(usage.plan);
	if (!planGroup) {
		return "unknownPlan";
	}
	const percents = coveredPercents(usage, planGroup, now);
	const {
		weeklyUsedPercent: weekly,
		sessionUsedPercent: session,
		monthlyUsedPercent: monthly,
	} = percents;
	const sessionException =
		planGroup === "plusBusiness" && expiresSoon(credit, now);
	let basis: Basis;
	if (monthly !== undefined && monthly >= MIN_PERCENT) {
		basis = "monthly";
	} else if (weekly !== undefined && weekly >= MIN_PERCENT) {
		basis = "weekly";
	} else if (sessionException && session === 100) {
		basis = "sessionExhausted";
	} else if (
		(weekly === undefined && monthly === undefined) ||
		(sessionException &&
			session === undefined &&
			usage.windows.some((w) => w.kind === "session" && w.scope === undefined))
	) {
		return "stale";
	} else {
		return "guard";
	}
	return { planGroup, basis, ...percents };
}

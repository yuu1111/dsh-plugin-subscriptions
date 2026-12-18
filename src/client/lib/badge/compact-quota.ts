import { matchesWindow } from "../../../core/window-match.js";
import { WINDOW_LENGTH_MS } from "../../../usage/constants.js";
import type { ProviderUsageDisplay } from "./usage-badge-types.js";

const durations = {
	session: WINDOW_LENGTH_MS.fiveHour,
	weekly: WINDOW_LENGTH_MS.weekly,
};

export function compactQuotaRows(
	display: ProviderUsageDisplay,
	now: number,
	showTarget: boolean,
) {
	const account = display.accounts.find((entry) => entry.isDefault);
	if (account === undefined) {
		return [];
	}
	const usage = account.usage;
	const fresh =
		showTarget &&
		usage?.supported === true &&
		!account.loadFailed &&
		!usage.refreshFailed &&
		!usage.stale &&
		(usage.staleAt === undefined || now < usage.staleAt);
	return (["session", "weekly"] as const).flatMap((kind) => {
		const window = account.windows.find(
			(entry) =>
				entry.kind === kind &&
				!entry.scope &&
				Number.isFinite(entry.usedPercent) &&
				(entry.durationMs === undefined ||
					matchesWindow(entry.durationMs, durations[kind])),
		);
		if (window === undefined) {
			return [];
		}
		const duration = window.durationMs ?? durations[kind];
		const timeLeft = (window.resetsAt ?? Number.NaN) - now;
		return [
			{
				kind,
				usedPercent: window.usedPercent,
				target:
					fresh && timeLeft > 0 && timeLeft <= duration
						? (100 * timeLeft) / duration
						: undefined,
			},
		];
	});
}

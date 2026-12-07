/**
 * Explain client-side gating; the server independently revalidates before spending.
 *
 * @param usage - 使用状況のウィンドウとリセットクレジット
 * @param now - 現在のエポックミリ秒
 * @returns ブロック理由の翻訳キー、実行可能なら undefined
 */
export function resetActionBlock(
	usage: {
		windows?: {
			kind: string;
			scope?: string;
			usedPercent: number;
			resetsAt?: number;
		}[];
		resetCredits?: { id?: string; expiresAt?: number }[];
		resetCreditsError?: string;
	},
	now = Date.now(),
): "resetUseGuard" | "resetUseRefresh" | "resetUseRestart" | undefined {
	const weekly = usage.windows?.find(
		(w) => w.kind === "weekly" && w.scope === undefined,
	);
	if (!weekly || !Number.isFinite(weekly.usedPercent)) {
		return "resetUseRefresh";
	}
	if (weekly.usedPercent < 80) {
		return "resetUseGuard";
	}
	if (
		weekly.resetsAt === undefined ||
		weekly.resetsAt <= now ||
		usage.resetCreditsError
	) {
		return "resetUseRefresh";
	}
	if (!usage.resetCredits?.some((c) => c.id)) {
		return "resetUseRestart";
	}
	if (
		!usage.resetCredits.some(
			(c) => c.id && (c.expiresAt === undefined || c.expiresAt > now),
		)
	) {
		return "resetUseRefresh";
	}
	return undefined;
}

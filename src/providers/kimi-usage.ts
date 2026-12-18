import { KIMI_API_BASE } from "../auth/kimi.js";
import type { KimiSession } from "../auth/session-types.js";
import { proxiedFetch } from "../core/http.js";
import type { ProviderUsage, UsageWindow } from "../core/usage-types.js";

interface KimiRatioPool {
	used_ratio?: number | string;
	reset_time?: string;
}

interface KimiCountWindow {
	limit?: number | string;
	used?: number | string;
	remaining?: number | string;
	resetTime?: string;
}

interface KimiUsagesWire {
	usages?: {
		limit_5h?: KimiRatioPool;
		limit_7d?: KimiRatioPool;
		limit_month_total?: KimiRatioPool;
		limit_month_code?: KimiRatioPool;
	};
	limits?: {
		window?: { duration?: number; timeUnit?: string };
		detail?: KimiCountWindow;
	}[];
	usage?: KimiCountWindow;
	user?: { membership?: { level?: string } };
	boosterWallet?: {
		status?: string;
		balance?: {
			type?: string;
			amount?: number | string;
			amountLeft?: number | string;
		};
		monthlyChargeLimit?: { currency?: string };
	};
}

interface KimiMeWire {
	user_level_name?: string;
	goods_version?: string;
}

function numeric(value: unknown): number | undefined {
	if (typeof value === "number") {
		return Number.isFinite(value) ? value : undefined;
	}
	if (typeof value === "string" && value.trim().length > 0) {
		const parsed = Number(value);
		return Number.isFinite(parsed) ? parsed : undefined;
	}
	return undefined;
}

function ratioPercent(value: unknown): number | undefined {
	const ratio = numeric(value);
	if (ratio === undefined) {
		return undefined;
	}
	return Math.min(100, Math.max(0, ratio * 100));
}

function instant(value: unknown): number | undefined {
	if (typeof value !== "string" || value.length === 0) {
		return undefined;
	}
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

function countPercent(window: KimiCountWindow | undefined): number | undefined {
	if (window === undefined) {
		return undefined;
	}
	const limit = numeric(window.limit);
	if (limit === undefined || limit <= 0) {
		return undefined;
	}
	const used =
		numeric(window.used) ??
		(() => {
			const remaining = numeric(window.remaining);
			return remaining === undefined ? undefined : limit - remaining;
		})();
	if (used === undefined) {
		return undefined;
	}
	return Math.min(100, Math.max(0, (used / limit) * 100));
}

function ratioWindow(
	pool: KimiRatioPool | undefined,
	kind: UsageWindow["kind"],
	durationMs: number,
	label?: string,
): UsageWindow[] {
	const usedPercent = ratioPercent(pool?.used_ratio);
	if (usedPercent === undefined) {
		return [];
	}
	const resetsAt = instant(pool?.reset_time);
	return [
		{
			kind,
			usedPercent,
			durationMs,
			...(label === undefined ? {} : { label }),
			...(resetsAt === undefined ? {} : { resetsAt }),
		},
	];
}

function walletBalance(
	wallet: KimiUsagesWire["boosterWallet"],
): ProviderUsage["credits"] {
	if (
		wallet === undefined ||
		wallet.status === "STATUS_DISABLED" ||
		wallet.status === "STATUS_FROZEN"
	) {
		return undefined;
	}
	if (wallet.balance?.type !== "BOOSTER") {
		return undefined;
	}
	const fixed =
		numeric(wallet.balance.amountLeft) ?? numeric(wallet.balance.amount);
	if (fixed === undefined) {
		return undefined;
	}
	const amount = fixed / 1_000_000;
	return {
		hasCredits: true,
		unlimited: false,
		balance: (amount > 0 && amount < 0.01 ? 0.01 : amount).toFixed(2),
		unit: "currency",
		...(wallet.monthlyChargeLimit?.currency === undefined
			? {}
			: { currency: wallet.monthlyChargeLimit.currency }),
	};
}

export async function fetchKimiUsage(
	session: KimiSession,
	fetchFn: typeof fetch = proxiedFetch,
	signal?: AbortSignal,
): Promise<ProviderUsage> {
	const headers = {
		authorization: `Bearer ${session.accessToken}`,
		accept: "application/json",
	};
	const response = await fetchFn(`${KIMI_API_BASE}/usages`, {
		headers,
		redirect: "error",
		...(signal === undefined ? {} : { signal }),
	});
	if (!response.ok) {
		throw new Error(
			`Kimi Code usage query failed (HTTP ${String(response.status)})`,
		);
	}
	const wire = (await response.json()) as KimiUsagesWire;

	const windows: UsageWindow[] = [];
	const fiveHour = ratioWindow(
		wire.usages?.limit_5h,
		"session",
		5 * 60 * 60_000,
	);
	windows.push(...fiveHour);
	windows.push(
		...ratioWindow(wire.usages?.limit_7d, "weekly", 7 * 24 * 60 * 60_000),
	);
	windows.push(
		...ratioWindow(
			wire.usages?.limit_month_total,
			"other",
			30 * 24 * 60 * 60_000,
		),
	);
	windows.push(
		...ratioWindow(
			wire.usages?.limit_month_code,
			"other",
			30 * 24 * 60 * 60_000,
			"Code",
		),
	);
	if (windows.length === 0) {
		for (const entry of wire.limits ?? []) {
			const minutes =
				entry.window?.timeUnit === "TIME_UNIT_MINUTE"
					? numeric(entry.window?.duration)
					: entry.window?.timeUnit === "TIME_UNIT_HOUR"
						? (numeric(entry.window?.duration) ?? 0) * 60
						: undefined;
			const usedPercent = countPercent(entry.detail);
			if (minutes === undefined || usedPercent === undefined) {
				continue;
			}
			const resetsAt = instant(entry.detail?.resetTime);
			windows.push({
				kind:
					minutes <= 360
						? "session"
						: minutes >= 7 * 24 * 60
							? "weekly"
							: "other",
				usedPercent,
				durationMs: minutes * 60_000,
				...(resetsAt === undefined ? {} : { resetsAt }),
			});
		}
		const legacyWeekly = countPercent(wire.usage);
		if (legacyWeekly !== undefined) {
			windows.push({
				kind: "weekly",
				usedPercent: legacyWeekly,
				durationMs: 7 * 24 * 60 * 60_000,
				...(instant(wire.usage?.resetTime) === undefined
					? {}
					: { resetsAt: instant(wire.usage?.resetTime)! }),
			});
		}
	}
	let plan =
		typeof wire.user?.membership?.level === "string" &&
		wire.user.membership.level.length > 0
			? wire.user.membership.level
			: undefined;
	try {
		const meResponse = await fetchFn(`${KIMI_API_BASE}/me`, {
			headers,
			redirect: "error",
			...(signal === undefined ? {} : { signal }),
		});
		if (meResponse.ok) {
			const me = (await meResponse.json()) as KimiMeWire;
			if (
				typeof me.user_level_name === "string" &&
				me.user_level_name.length > 0
			) {
				plan = me.user_level_name;
			}
		}
	} catch {}

	const credits = walletBalance(wire.boosterWallet);
	return {
		supported: true,
		windows,
		...(plan === undefined ? {} : { plan }),
		...(credits === undefined ? {} : { credits }),
	};
}

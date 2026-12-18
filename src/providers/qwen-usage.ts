import { QWEN_TOKEN_PLAN_BASE } from "../auth/qwen.js";
import {
	exchangeQwenCliToken,
	QwenConsoleError,
	qwenConsoleApi,
} from "../auth/qwen-console.js";
import type { QwenSession } from "../auth/session-types.js";
import { proxiedFetch } from "../core/http.js";
import type { ProviderUsage, UsageWindow } from "../core/usage-types.js";

const TOKEN_PLAN_USAGE = "zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/usage";
const TOKEN_PLAN_SUBSCRIPTION =
	"zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/subscription";
const TOKEN_PLAN_QUOTA =
	"zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/quota-config";
const BSS_GATEWAY = "https://cli.qianwenai.com/data/v2/api.json";

function record(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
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

function text(value: unknown): string | undefined {
	if (typeof value === "string" && value.trim().length > 0) {
		return value.trim();
	}
	if (typeof value === "number" && Number.isFinite(value)) {
		return String(value);
	}
	return undefined;
}

function instant(value: unknown): number | undefined {
	const asNumber = numeric(value);
	if (asNumber !== undefined) {
		if (asNumber > 1e12) {
			return asNumber;
		}
		if (asNumber > 1e9) {
			return asNumber * 1000;
		}
		return undefined;
	}
	if (typeof value !== "string" || value.length === 0) {
		return undefined;
	}
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

interface QwenUsageWire {
	per1MonthPercentage?: number;
	per1MonthResetTime?: number;
	per1WeekPercentage?: number;
	per1WeekResetTime?: number;
}

interface QwenSubscriptionWire {
	status?: string;
	specCode?: string;
	remainingDays?: number;
	endTime?: number;
}

export interface QwenUsageResult {
	usage: ProviderUsage;
	updated?: QwenSession;
}

async function fetchBalance(
	credentials: NonNullable<QwenSession["console"]>,
	fetchFn: typeof fetch,
	signal: AbortSignal,
): Promise<{ amount: string; currency?: string } | undefined> {
	const response = await fetchFn(BSS_GATEWAY, {
		method: "POST",
		redirect: "error",
		signal,
		headers: {
			accept: "application/json",
			"content-type": "application/json",
			authorization: `Bearer ${credentials.accessToken}`,
			"user-agent": "qianwen-cli/1.10.0",
		},
		body: JSON.stringify({
			product: "BssOpenAPI-V3",
			action: "GetFundAccountAvailableAmount",
			version: "2026-02-10",
			region: "cn-beijing",
			params: {},
		}),
	});
	if (!response.ok) {
		return undefined;
	}
	const body = (await response.json().catch(() => undefined)) as unknown;
	const envelope = record(body);
	if (envelope === undefined || text(envelope.code) !== "200") {
		return undefined;
	}
	const data = record(envelope.data);
	const amount = numeric(data?.AvailableAmount);
	if (amount === undefined) {
		return undefined;
	}
	const currency = text(data?.Currency);
	return {
		amount: amount.toFixed(2),
		...(currency === undefined ? {} : { currency }),
	};
}

export async function fetchQwenUsage(
	session: QwenSession,
	fetchFn: typeof fetch = proxiedFetch,
	signal?: AbortSignal,
): Promise<QwenUsageResult> {
	const credentials = session.console;
	if (credentials === undefined) {
		return { usage: { supported: false } };
	}
	if (credentials.expiresAt <= Date.now()) {
		throw new Error("Qwen quota login expired; log in for quota again");
	}
	const controller = signal ?? new AbortController().signal;

	let cliAccessToken = credentials.cliAccessToken;
	let updated: QwenSession | undefined;
	let freshlyExchanged = false;
	if (cliAccessToken === undefined) {
		cliAccessToken = await exchangeQwenCliToken(
			credentials.accessToken,
			fetchFn,
			controller,
		);
		freshlyExchanged = true;
		updated = { ...session, console: { ...credentials, cliAccessToken } };
	}

	const call = async (
		api: string,
		data: Record<string, unknown>,
	): Promise<Record<string, unknown>> => {
		try {
			return await qwenConsoleApi(
				api,
				data,
				cliAccessToken as string,
				fetchFn,
				controller,
			);
		} catch (first) {
			controller.throwIfAborted();
			if (
				freshlyExchanged ||
				!(first instanceof QwenConsoleError) ||
				!first.unauthorized
			) {
				throw first;
			}
			cliAccessToken = await exchangeQwenCliToken(
				credentials.accessToken,
				fetchFn,
				controller,
			);
			freshlyExchanged = true;
			updated = { ...session, console: { ...credentials, cliAccessToken } };
			return qwenConsoleApi(api, data, cliAccessToken, fetchFn, controller);
		}
	};

	const tokenPlan =
		session.baseURL === QWEN_TOKEN_PLAN_BASE ||
		session.accessToken.startsWith("sk-sp-");
	const usageWire: QwenUsageWire = await call(TOKEN_PLAN_USAGE, {}).catch(
		(error) => {
			controller.throwIfAborted();
			if (
				!tokenPlan &&
				error instanceof QwenConsoleError &&
				!error.unauthorized &&
				(error.status === undefined ||
					(error.status >= 400 && error.status < 500 && error.status !== 429))
			) {
				return {};
			}
			throw error;
		},
	);
	const optional = async (
		api: string,
		data: Record<string, unknown>,
	): Promise<Record<string, unknown>> => {
		try {
			return await call(api, data);
		} catch {
			controller.throwIfAborted();
			return {};
		}
	};
	const subscription = (await optional(TOKEN_PLAN_SUBSCRIPTION, {
		commodityCode: "sfm_tokenplansolo_public_cn",
	})) as QwenSubscriptionWire;
	const plan = text(subscription.specCode) ?? text(subscription.status);
	const monthly = numeric(usageWire.per1MonthPercentage);
	const weekly = numeric(usageWire.per1WeekPercentage);
	const usedRatio = monthly ?? weekly;
	if (usedRatio === undefined) {
		const balance = await fetchBalance(credentials, fetchFn, controller);
		return {
			usage: {
				supported: true,
				...(plan === undefined ? {} : { plan }),
				...(balance === undefined
					? {}
					: {
							credits: {
								hasCredits: true,
								unlimited: false,
								balance: balance.amount,
								unit: "currency" as const,
								...(balance.currency === undefined
									? {}
									: { currency: balance.currency }),
							},
						}),
			},
			...(updated === undefined ? {} : { updated }),
		};
	}

	const percent = Math.min(100, Math.max(0, usedRatio * 100));
	const resetAt = instant(
		monthly !== undefined
			? usageWire.per1MonthResetTime
			: usageWire.per1WeekResetTime,
	);
	const window: UsageWindow = {
		kind: monthly !== undefined ? "other" : "weekly",
		durationMs: (monthly !== undefined ? 30 : 7) * 24 * 60 * 60_000,
		usedPercent: percent,
		...(resetAt === undefined ? {} : { resetsAt: resetAt }),
	};
	let credits: ProviderUsage["credits"];
	if (plan !== undefined) {
		const quotaWire = await optional(TOKEN_PLAN_QUOTA, {});
		const tier = record(quotaWire[plan]);
		const total =
			monthly === undefined
				? (numeric(tier?.weekly) ?? numeric(tier?.monthly))
				: (numeric(tier?.monthly) ?? numeric(tier?.weekly));
		if (total !== undefined && total > 0) {
			credits = {
				hasCredits: true,
				unlimited: false,
				balance: (total * Math.max(0, 1 - usedRatio)).toFixed(0),
				unit: "credit",
			};
		}
	}

	return {
		usage: {
			supported: true,
			windows: [window],
			...(plan === undefined ? {} : { plan }),
			...(credits === undefined ? {} : { credits }),
		},
		...(updated === undefined ? {} : { updated }),
	};
}

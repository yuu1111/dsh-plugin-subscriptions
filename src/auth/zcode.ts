import { randomBytes } from "node:crypto";
import { proxiedFetch } from "../core/http.js";
import { requireHttpsAuthorizeUrl } from "./authorize-url.js";
import type { GlmSession } from "./session-types.js";

export type GlmStation = "bigmodel" | "zai";

export const ZCODE_HOST = "https://zcode.z.ai";
const FLOW_TTL_MS = 300_000;
const MIN_POLL_MS = 2000;
const MAX_POLL_FAILURES = 5;
const REQUEST_TIMEOUT_MS = 30_000;
const KEY_NAME = "zcode-api-key";
const KEY_LIFETIME_MS = 30 * 24 * 60 * 60_000;

const STATIONS = Object.freeze({
	bigmodel: Object.freeze({
		bizHost: "https://bigmodel.cn",
		scheme: "raw" as const,
		loginUrl: undefined,
		secretRequired: false,
	}),
	zai: Object.freeze({
		bizHost: "https://api.z.ai",
		scheme: "bearer" as const,
		loginUrl: "https://api.z.ai/api/auth/z/login",
		secretRequired: true,
	}),
});

interface Envelope {
	code?: number | string;
	msg?: string;
	message?: string;
	data?: unknown;
	success?: boolean;
	logid?: string;
}

export interface GlmLoginAttempt {
	readonly authorizeUrl: string;
	wait(): Promise<GlmSession>;
	cancel(): void;
}

export interface ZcodeOptions {
	fetchFn?: typeof fetch;
	now?: () => number;
	signal?: AbortSignal;
	minPollMs?: number;
}

function failure(message: string): Error {
	return new Error(message);
}

function isAuthCode(code: string): boolean {
	return code === "1000" || code === "1001" || code === "401";
}

function okEnvelope(raw: unknown, what: string): unknown {
	if (typeof raw !== "object" || raw === null) {
		throw failure(`ZCode ${what} returned an unexpected response`);
	}
	const envelope = raw as Envelope;
	const code = envelope.code === undefined ? undefined : String(envelope.code);
	if (code !== undefined && code !== "0" && code !== "200") {
		const detail = envelope.msg ?? envelope.message;
		if (isAuthCode(code)) {
			throw new ZcodeError(`ZCode ${what} was not authorized`, 401);
		}
		throw failure(
			`ZCode ${what} failed${detail === undefined || detail.length === 0 ? "" : `: ${detail}`}`,
		);
	}
	if (envelope.success === false) {
		throw failure(`ZCode ${what} failed`);
	}
	return envelope.data;
}

function record(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function text(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0
		? value.trim()
		: undefined;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) {
			reject(
				signal.reason instanceof Error
					? signal.reason
					: failure("login cancelled"),
			);
			return;
		}
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		timer.unref();
		const onAbort = (): void => {
			clearTimeout(timer);
			reject(
				signal.reason instanceof Error
					? signal.reason
					: failure("login cancelled"),
			);
		};
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

async function requestJson(
	fetchFn: typeof fetch,
	url: string,
	init: {
		method?: string;
		headers?: Record<string, string>;
		body?: unknown;
		signal: AbortSignal;
	},
	what: string,
): Promise<unknown> {
	const response = await fetchFn(url, {
		method: init.method ?? "GET",
		redirect: "error",
		signal: AbortSignal.any([
			init.signal,
			AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		]),
		headers: {
			accept: "application/json",
			...(init.body === undefined
				? {}
				: { "content-type": "application/json" }),
			...init.headers,
		},
		...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
	});
	if (
		response.redirected ||
		(response.status >= 300 && response.status < 400)
	) {
		throw failure("ZCode redirected the login request; refusing to follow");
	}
	if (response.status === 204) {
		return undefined;
	}
	let parsed: unknown;
	try {
		parsed = await response.json();
	} catch {
		init.signal.throwIfAborted();
		if (!response.ok) {
			throw new ZcodeError(
				`ZCode ${what} failed (HTTP ${String(response.status)})`,
				response.status,
			);
		}
		throw failure(
			`ZCode ${what} returned a non-JSON response (HTTP ${String(response.status)})`,
		);
	}
	if (!response.ok) {
		const code = String(record(parsed)?.code);
		if (response.status === 400 && code === "3004") {
			throw new ZcodeError("the ZCode login flow expired; start again");
		}
		const status =
			response.status === 403 || !isAuthCode(code) ? response.status : 401;
		throw new ZcodeError(
			`ZCode ${what} failed (HTTP ${String(response.status)})`,
			status,
		);
	}
	return parsed;
}

export async function startGlmLogin(
	station: GlmStation,
	options: ZcodeOptions = {},
): Promise<GlmLoginAttempt> {
	const fetchFn = options.fetchFn ?? proxiedFetch;
	const now = options.now ?? Date.now;
	const controller = new AbortController();
	let pollToken = randomBytes(32).toString("hex");

	const init = await requestJson(
		fetchFn,
		`${ZCODE_HOST}/api/v1/oauth/cli/init`,
		{
			method: "POST",
			headers: { authorization: `Bearer ${pollToken}` },
			body: { provider: station },
			signal: options.signal ?? controller.signal,
		},
		"login start",
	);
	options.signal?.throwIfAborted();
	const data = record(okEnvelope(init, "login start"));
	const flowId = text(data?.flow_id);
	const rawAuthorizeUrl = text(data?.authorize_url);
	if (flowId === undefined || rawAuthorizeUrl === undefined) {
		throw failure("ZCode login start returned no flow id or authorization URL");
	}
	const authorizeUrl = requireHttpsAuthorizeUrl(rawAuthorizeUrl);
	pollToken = text(data?.poll_token) ?? pollToken;
	const intervalMs = Math.max(
		options.minPollMs ?? MIN_POLL_MS,
		typeof data?.poll_interval_sec === "number" && data.poll_interval_sec > 0
			? data.poll_interval_sec * 1000
			: MIN_POLL_MS,
	);
	const serverTime =
		typeof data?.server_time === "number" ? data.server_time * 1000 : now();
	const ttlMs =
		typeof data?.expires_at === "number"
			? Math.max(0, data.expires_at * 1000 - serverTime)
			: FLOW_TTL_MS;
	const expiresAt = now() + ttlMs;

	let settled = false;
	let rejectLogin!: (error: Error) => void;
	let resolveLogin!: (session: GlmSession) => void;
	const waitPromise = new Promise<GlmSession>((resolve, reject) => {
		resolveLogin = resolve;
		rejectLogin = reject;
	});
	waitPromise.catch(() => undefined);

	const settle = (error?: Error, session?: GlmSession): void => {
		if (settled) {
			return;
		}
		settled = true;
		if (error !== undefined) {
			rejectLogin(error);
		} else if (session !== undefined) {
			resolveLogin(session);
		}
	};

	const poll = async (): Promise<void> => {
		let failures = 0;
		while (true) {
			await sleep(intervalMs, controller.signal);
			if (now() >= expiresAt) {
				settle(
					failure("the ZCode login timed out before authorization completed"),
				);
				return;
			}
			let polled: unknown;
			try {
				polled = await requestJson(
					fetchFn,
					`${ZCODE_HOST}/api/v1/oauth/cli/poll/${encodeURIComponent(flowId)}`,
					{
						headers: { authorization: `Bearer ${pollToken}` },
						signal: controller.signal,
					},
					"login poll",
				);
				failures = 0;
			} catch (error) {
				if (controller.signal.aborted) {
					throw error;
				}
				if (error instanceof ZcodeError && /expired/.test(error.message)) {
					throw error;
				}
				failures += 1;
				if (failures > MAX_POLL_FAILURES) {
					throw error;
				}
				continue;
			}
			const state = record(okEnvelope(polled, "login poll"));
			const status = text(state?.status);
			if (status === "pending") {
				continue;
			}
			if (status === "failed") {
				settle(failure("the ZCode authorization was declined or failed"));
				return;
			}
			if (status !== "ready") {
				settle(failure("ZCode login returned an unexpected polling state"));
				return;
			}
			settle(
				undefined,
				await completeLogin(
					station,
					state ?? {},
					now,
					fetchFn,
					controller.signal,
				),
			);
			return;
		}
	};

	void poll().catch((error: unknown) => {
		settle(error instanceof Error ? error : failure(String(error)));
	});

	return {
		authorizeUrl,
		wait: () => waitPromise,
		cancel: () => {
			controller.abort(failure("login cancelled"));
			settle(failure("login cancelled"));
		},
	};
}

async function completeLogin(
	station: GlmStation,
	ready: Record<string, unknown>,
	now: () => number,
	fetchFn: typeof fetch,
	signal: AbortSignal,
): Promise<GlmSession> {
	const nested = record(station === "zai" ? ready.zai : ready.bigmodel);
	const accountToken =
		text(nested?.access_token) ??
		text(nested?.accessToken) ??
		text(ready.access_token) ??
		text(ready.accessToken);
	if (accountToken === undefined) {
		throw failure("ZCode login finished without an account token");
	}
	const user = record(ready.user) ?? record(nested?.user);
	const account = text(user?.email) ?? text(user?.name);
	const businessToken = await businessTokenOf(
		station,
		accountToken,
		fetchFn,
		signal,
	);
	const apiKey = await mintKey(station, businessToken, fetchFn, signal);
	return {
		accessToken: apiKey,
		refreshToken: businessToken,
		expiresAt: now() + KEY_LIFETIME_MS,
		station,
		...(account === undefined ? {} : { account }),
	};
}

async function businessTokenOf(
	station: GlmStation,
	accountToken: string,
	fetchFn: typeof fetch,
	signal: AbortSignal,
): Promise<string> {
	const spec = STATIONS[station];
	if (spec.loginUrl === undefined) {
		return accountToken;
	}
	const raw = await requestJson(
		fetchFn,
		spec.loginUrl,
		{
			method: "POST",
			body: { token: accountToken },
			signal,
		},
		"business login",
	);
	const data = record(okEnvelope(raw, "business login"));
	const token = text(data?.access_token) ?? text(data?.accessToken);
	if (token === undefined) {
		throw failure("ZCode business login returned no access token");
	}
	return token;
}

export async function mintKey(
	station: GlmStation,
	businessToken: string,
	fetchFn: typeof fetch = proxiedFetch,
	signal: AbortSignal = new AbortController().signal,
): Promise<string> {
	const spec = STATIONS[station];
	try {
		return await provisionKey(
			spec.bizHost,
			spec.secretRequired,
			spec.scheme === "bearer" ? `Bearer ${businessToken}` : businessToken,
			fetchFn,
			signal,
		);
	} catch (error) {
		signal.throwIfAborted();
		if (
			station !== "bigmodel" ||
			!(error instanceof ZcodeError) ||
			error.status !== 401
		) {
			throw error;
		}
		return provisionKey(
			spec.bizHost,
			spec.secretRequired,
			`Bearer ${businessToken}`,
			fetchFn,
			signal,
		);
	}
}

async function provisionKey(
	bizHost: string,
	secretRequired: boolean,
	authorization: string,
	fetchFn: typeof fetch,
	signal: AbortSignal,
): Promise<string> {
	const biz = (
		path: string,
		init: { method?: string; body?: unknown } = {},
	): Promise<unknown> =>
		requestJson(
			fetchFn,
			`${bizHost}${path}`,
			{
				...(init.method === undefined ? {} : { method: init.method }),
				headers: { authorization },
				...(init.body === undefined ? {} : { body: init.body }),
				signal,
			},
			"business request",
		);

	const customer = record(
		okEnvelope(
			await biz("/api/biz/customer/getCustomerInfo"),
			"customer lookup",
		),
	);
	const organizations = Array.isArray(customer?.organizations)
		? customer.organizations
		: [];
	const orgs = organizations
		.map(record)
		.filter((org): org is Record<string, unknown> => org !== undefined);
	const projectsOf = (
		org: Record<string, unknown>,
	): Record<string, unknown>[] =>
		(Array.isArray(org.projects) ? org.projects : [])
			.map(record)
			.filter(
				(project): project is Record<string, unknown> => project !== undefined,
			);
	const withProjects = orgs.filter((org) => projectsOf(org).length > 0);
	if (withProjects.length === 0) {
		throw failure(
			"this GLM account has no organization with a coding-plan project",
		);
	}
	const org =
		withProjects.find((entry) =>
			String(entry.organizationName ?? "").includes("默认机构"),
		) ?? withProjects[0];
	if (org === undefined) {
		throw failure("GLM organization is unavailable");
	}
	const projects = projectsOf(org);
	const project =
		projects.find((entry) =>
			String(entry.projectName ?? "").includes("默认项目"),
		) ?? projects[0];
	const organizationId = text(org.organizationId);
	const projectId = text(project?.projectId);
	if (organizationId === undefined || projectId === undefined) {
		throw failure(
			"ZCode could not resolve the coding-plan organization/project",
		);
	}
	const keysPath =
		`/api/biz/v1/organization/${encodeURIComponent(organizationId)}` +
		`/projects/${encodeURIComponent(projectId)}/api_keys`;

	const listed = await biz(keysPath);
	const listedKeys = okEnvelope(listed, "key list");
	const keys = (Array.isArray(listedKeys) ? listedKeys : [])
		.map(record)
		.filter((entry): entry is Record<string, unknown> => entry !== undefined);
	let apiKey = keys.find((entry) => entry.name === KEY_NAME)?.apiKey;
	if (text(apiKey) === undefined) {
		const created = record(
			okEnvelope(
				await biz(keysPath, { method: "POST", body: { name: KEY_NAME } }),
				"key create",
			),
		);
		apiKey = created?.apiKey;
	}
	const keyId = text(apiKey);
	if (keyId === undefined) {
		throw failure("ZCode did not return a coding-plan API key");
	}

	const copied = await biz(`${keysPath}/copy/${encodeURIComponent(keyId)}`);
	signal.throwIfAborted();
	const secret =
		copied === undefined
			? undefined
			: text(record(okEnvelope(copied, "key copy"))?.secretKey);
	if (secretRequired && secret === undefined) {
		throw failure(
			"ZCode did not return the key secret required by the z.ai station",
		);
	}
	return secret === undefined ? keyId : `${keyId}.${secret}`;
}

export async function refreshGlm(
	session: GlmSession,
	fetchFn: typeof fetch = proxiedFetch,
): Promise<GlmSession> {
	const apiKey = await mintKey(session.station, session.refreshToken, fetchFn);
	return {
		...session,
		accessToken: apiKey,
		expiresAt: Date.now() + KEY_LIFETIME_MS,
	};
}

export function isGlmPermanentRefreshError(error: unknown): boolean {
	return (
		error instanceof ZcodeError &&
		(error.status === 401 || error.status === 403)
	);
}

export class ZcodeError extends Error {
	constructor(
		message: string,
		readonly status?: number,
	) {
		super(message);
		this.name = "ZcodeError";
	}
}

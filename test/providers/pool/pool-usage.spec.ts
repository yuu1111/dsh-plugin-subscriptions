import assert from "node:assert/strict";
import { test } from "node:test";
import { LlmError } from "@deepseek-ai/dsh-llm";
import { OAuthEndpointError } from "../../../src/core/oauth-error.js";
import type { ProviderId } from "../../../src/core/provider-id.js";
import type { ProviderUsage } from "../../../src/core/usage-types.js";
import { PoolUsageTracker } from "../../../src/providers/pool/usage.js";

const fiveMinutes = 5 * 60_000;
const now = 1_800_000_000_000;

const MEMBER = {
	provider: "claude" as const,
	account: "a1",
	model: "claude-opus-5",
};
const CODEX_MEMBER = {
	provider: "codex" as const,
	account: "a1",
	model: "gpt-5.4",
};

const OK_USAGE: ProviderUsage = {
	supported: true,
	windows: [{ kind: "session", usedPercent: 10 }],
};

/**
 * 呼び出しを数え、あらかじめ決めた応答を返す取得関数を 1 つ持つトラッカー
 */
const FRESH_SNAPSHOT = {
	...OK_USAGE,
	fetchedAt: now,
	staleAt: now + fiveMinutes,
	stale: false,
	refreshFailed: false,
};

function trackerOf(fetcher: () => Promise<ProviderUsage>): {
	tracker: PoolUsageTracker;
	calls: { count: number };
} {
	const calls = { count: 0 };
	const tracker = new PoolUsageTracker(
		(provider: ProviderId, account: string) =>
			(provider === MEMBER.provider || provider === CODEX_MEMBER.provider) &&
			account === MEMBER.account
				? () => {
						calls.count += 1;
						return fetcher();
					}
				: undefined,
	);
	return { tracker, calls };
}

void test("quotaFor: a cached 429 survives auth changes for other accounts only", async () => {
	const error = new OAuthEndpointError(
		"claude usage token endpoint error (HTTP 429)",
		429,
		undefined,
		60_000,
	);
	const { tracker, calls } = trackerOf(() => Promise.reject(error));
	const first = await tracker.quotaFor(MEMBER, false);
	assert.deepEqual(first, { available: true, urgency: 0, fetchedAt: 0 });
	tracker.invalidate(MEMBER.provider, "a2");
	tracker.invalidate("codex", MEMBER.account);
	const second = await tracker.quotaFor(MEMBER, false);
	assert.deepEqual(second, { available: true, urgency: 0, fetchedAt: 0 });
	assert.equal(calls.count, 1, "the cooling-down failure must not be retried");
	tracker.invalidate(MEMBER.provider, MEMBER.account);
	await tracker.quotaFor(MEMBER, false);
	assert.equal(calls.count, 2);
});

void test("quotaFor: a failure with no retry-after falls back to the default TTL", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now });
	const { tracker, calls } = trackerOf(() =>
		Promise.reject(new Error("network blip")),
	);
	await tracker.quotaFor(MEMBER, false);
	t.mock.timers.tick(fiveMinutes - 1);
	await tracker.quotaFor(MEMBER, false);
	assert.equal(calls.count, 1, "still within the default TTL");
	t.mock.timers.tick(1);
	await tracker.quotaFor(MEMBER, false);
	assert.equal(calls.count, 2, "the TTL expired, so this call retries");
});

void test("quotaFor: a missing/invalid credential is never negative-cached, so recovery is immediate", async () => {
	let broken = true;
	const { tracker, calls } = trackerOf(() =>
		broken
			? Promise.reject(new LlmError("logged out", "MISSING_CREDENTIAL"))
			: Promise.resolve(OK_USAGE),
	);
	const first = await tracker.quotaFor(MEMBER, false);
	assert.deepEqual(first, { available: false, urgency: 0, fetchedAt: 0 });
	broken = false;
	const second = await tracker.quotaFor(MEMBER, false);
	assert.equal(second.available, true);
	assert.equal(
		calls.count,
		2,
		"every call re-checks credentials live, no cooldown",
	);
});

void test("quotaFor: a stale success still serves cached data while a background refresh runs", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now });
	const refresh = Promise.withResolvers<ProviderUsage>();
	let initial = true;
	const { tracker, calls } = trackerOf(async () =>
		initial ? OK_USAGE : refresh.promise,
	);
	await tracker.quotaFor(MEMBER, false);
	initial = false;
	t.mock.timers.tick(fiveMinutes - 1);
	assert.equal((await tracker.quotaFor(MEMBER, false)).available, true);
	assert.equal(calls.count, 1);
	t.mock.timers.tick(1);
	const stale = await tracker.quotaFor(MEMBER, false);
	assert.equal(stale.available, true);
	refresh.resolve(OK_USAGE);
	assert.equal(
		calls.count,
		2,
		"the stale read triggered exactly one background refresh",
	);
});

void test("displaySnapshotFor: a live failure cooldown is never bypassed, even by a forced (manual refresh) call", async () => {
	const error = new OAuthEndpointError(
		"claude usage token endpoint error (HTTP 429)",
		429,
		undefined,
		60_000,
	);
	const { tracker, calls } = trackerOf(() => Promise.reject(error));
	await assert.rejects(
		tracker.displaySnapshotFor("claude", "a1", false),
		error,
	);
	await assert.rejects(tracker.displaySnapshotFor("claude", "a1", true), error);
	assert.equal(
		calls.count,
		1,
		"force must not punch through an active cooldown",
	);
});

void test("displaySnapshotFor: force bypasses a fresh SUCCESS cache for an honest re-check", async () => {
	const { tracker, calls } = trackerOf(() => Promise.resolve(OK_USAGE));
	await tracker.displaySnapshotFor("claude", "a1", false);
	await tracker.displaySnapshotFor("claude", "a1", false);
	assert.equal(calls.count, 1, "plain calls reuse the fresh cache");
	await tracker.displaySnapshotFor("claude", "a1", true);
	assert.equal(
		calls.count,
		2,
		"a forced call re-fetches regardless of freshness",
	);
});

void test("displaySnapshotFor: a provider without a usage fetcher answers supported:false", async () => {
	const tracker = new PoolUsageTracker(() => undefined);
	const usage = await tracker.displaySnapshotFor("grok", "a1", false);
	assert.deepEqual(usage, { supported: false });
});

void test("displaySnapshotFor: a rate limit after a prior success serves the stale snapshot instead of throwing", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now });
	let rateLimited = false;
	const { tracker, calls } = trackerOf(() => {
		if (rateLimited) {
			return Promise.reject(
				new OAuthEndpointError(
					"claude usage token endpoint error (HTTP 429)",
					429,
					undefined,
					60_000,
				),
			);
		}
		return Promise.resolve(OK_USAGE);
	});

	const first = await tracker.displaySnapshotFor("claude", "a1", false);
	assert.deepEqual(first, FRESH_SNAPSHOT);

	t.mock.timers.tick(fiveMinutes - 1);
	assert.deepEqual(
		await tracker.displaySnapshotFor("claude", "a1", false),
		FRESH_SNAPSHOT,
	);
	assert.equal(calls.count, 1);
	t.mock.timers.tick(1);
	rateLimited = true;
	const second = await tracker.displaySnapshotFor("claude", "a1", false);
	const stale = {
		...FRESH_SNAPSHOT,
		stale: true,
		refreshFailed: true,
		retryAt: now + fiveMinutes + 60_000,
	};
	assert.deepEqual(
		second,
		stale,
		"a rate-limited refresh should serve the last-known snapshot, not throw",
	);
	assert.equal(calls.count, 2);

	const third = await tracker.displaySnapshotFor("claude", "a1", false);
	const forced = await tracker.displaySnapshotFor("claude", "a1", true);
	assert.deepEqual(third, stale);
	assert.deepEqual(forced, stale);
	assert.equal(
		calls.count,
		2,
		"the live cooldown must not be bypassed even by a forced call",
	);
});

void test("displaySnapshotFor: the stale snapshot is carried across consecutive failure cooldowns", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now });
	const FRESH_USAGE: ProviderUsage = {
		supported: true,
		windows: [{ kind: "session", usedPercent: 42 }],
	};
	let answer: ProviderUsage | "rate-limited" = OK_USAGE;
	const { tracker, calls } = trackerOf(() => {
		if (answer === "rate-limited") {
			return Promise.reject(
				new OAuthEndpointError(
					"claude usage token endpoint error (HTTP 429)",
					429,
					undefined,
					10,
				),
			);
		}
		return Promise.resolve(answer);
	});

	assert.deepEqual(
		await tracker.displaySnapshotFor("claude", "a1", false),
		FRESH_SNAPSHOT,
	);
	t.mock.timers.tick(fiveMinutes);
	answer = "rate-limited";
	const stale = {
		...FRESH_SNAPSHOT,
		stale: true,
		refreshFailed: true,
		retryAt: now + fiveMinutes + 10,
	};

	assert.deepEqual(
		await tracker.displaySnapshotFor("claude", "a1", false),
		stale,
	);
	assert.equal(calls.count, 2);

	t.mock.timers.tick(9);
	assert.deepEqual(
		await tracker.displaySnapshotFor("claude", "a1", true),
		stale,
	);
	assert.equal(calls.count, 2);
	t.mock.timers.tick(1);
	assert.deepEqual(
		await tracker.displaySnapshotFor("claude", "a1", false),
		{ ...stale, retryAt: now + fiveMinutes + 20 },
		"a second consecutive failure must not lose the stale snapshot",
	);
	assert.equal(calls.count, 3, "the expired cooldown allowed one retry");
	assert.deepEqual(
		await tracker.displaySnapshotFor("claude", "a1", false),
		{ ...stale, retryAt: now + fiveMinutes + 20 },
		"and the new cooldown keeps serving it",
	);
	assert.equal(calls.count, 3);

	t.mock.timers.tick(10);
	answer = FRESH_USAGE;
	assert.deepEqual(await tracker.displaySnapshotFor("claude", "a1", false), {
		...FRESH_USAGE,
		fetchedAt: Date.now(),
		staleAt: Date.now() + fiveMinutes,
		stale: false,
		refreshFailed: false,
	});
	assert.equal(calls.count, 4);
});

void test("quotaFor: remaining Codex credits keep an exhausted window selectable", async () => {
	const funded = { hasCredits: true, unlimited: false, balance: "13677.11" };
	const { tracker } = trackerOf(async () => ({
		supported: true,
		windows: [{ kind: "weekly", usedPercent: 100 }],
		credits: funded,
	}));
	const quota = await tracker.quotaFor(CODEX_MEMBER, false);
	assert.equal(quota.exhausted, undefined);
	assert.equal(quota.creditFunded, true);
	assert.equal(quota.available, false);
	assert.equal(quota.urgency, 0);
	assert.equal(
		(await tracker.quotaFor(MEMBER, false)).exhausted,
		true,
		"the same balance does not fund a non-Codex account",
	);
});

void test("quotaFor: a positive balance funds an exhausted window even if hasCredits is false", async () => {
	const { tracker } = trackerOf(async () => ({
		supported: true,
		windows: [{ kind: "weekly", usedPercent: 100 }],
		credits: { hasCredits: false, unlimited: false, balance: "10" },
	}));
	assert.equal(
		(await tracker.quotaFor(CODEX_MEMBER, false)).creditFunded,
		true,
	);
});

void test("quotaFor: a zero balance, overage block, or missing balance flag does not fund an exhausted window", async () => {
	for (const credits of [
		{ hasCredits: true, unlimited: false, balance: "0" },
		{ hasCredits: true, unlimited: false, overageLimitReached: true },
		{ hasCredits: false, unlimited: false },
	]) {
		const { tracker } = trackerOf(async () => ({
			supported: true,
			windows: [{ kind: "weekly", usedPercent: 100 }],
			credits,
		}));
		assert.equal(
			(await tracker.quotaFor(CODEX_MEMBER, false)).exhausted,
			true,
			JSON.stringify(credits),
		);
	}
});

void test("quotaFor: a confirmed credit balance survives a usage-endpoint failure", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now });
	let fail = false;
	const { tracker, calls } = trackerOf(async () => {
		if (fail) {
			throw new Error("offline");
		}
		return {
			supported: true,
			windows: [{ kind: "weekly", usedPercent: 100 }],
			credits: { hasCredits: true, unlimited: true },
		};
	});
	await tracker.quotaFor(CODEX_MEMBER, false);
	t.mock.timers.tick(fiveMinutes);
	fail = true;
	const failed = await tracker.quotaFor(CODEX_MEMBER, false);
	assert.equal(calls.count, 2);
	assert.equal(failed.creditFunded, true);
	assert.equal(failed.exhausted, undefined);
	assert.equal(failed.available, false);
});

for (const used of [94.99, 95, 99.99, 100, 105]) {
	void test(`quotaFor: raw ${used}% distinguishes near-full from exhausted`, async () => {
		const { tracker } = trackerOf(async () => ({
			supported: true,
			windows: [{ kind: "weekly", usedPercent: used }],
		}));
		const quota = await tracker.quotaFor(MEMBER, false);
		assert.equal(quota.available, used < 95);
		assert.equal(quota.exhausted === true, used >= 100);
	});
}

void test("quotaFor: exhaustion applies only to the requested model, even after a fetch failure", async () => {
	let fail = false;
	const { tracker } = trackerOf(async () => {
		if (fail) {
			throw new Error("offline");
		}
		return {
			supported: true,
			windows: [
				{
					kind: "weekly",
					scope: "opus",
					usedPercent: 100,
					resetsAt: Date.now() - 1000,
				},
				{ kind: "weekly", scope: "sonnet", usedPercent: 20 },
			],
		};
	});
	assert.equal(
		(await tracker.quotaFor(MEMBER, false)).exhausted,
		true,
		"reset timestamp alone does not confirm a reset",
	);
	assert.equal(
		(await tracker.quotaFor({ ...MEMBER, model: "claude-sonnet-5" }, false))
			.exhausted,
		undefined,
	);
	fail = true;
	await tracker.displaySnapshotFor(MEMBER.provider, MEMBER.account, true);
	assert.equal((await tracker.quotaFor(MEMBER, false)).exhausted, true);
	assert.equal(
		(await tracker.quotaFor({ ...MEMBER, model: "claude-sonnet-5" }, false))
			.exhausted,
		undefined,
	);
});

void test("quotaFor: exhausted snapshot awaits expired refresh and restores routing on the same call", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now });
	let finish: ((usage: ProviderUsage) => void) | undefined;
	let reads = 0;
	const { tracker, calls } = trackerOf(async () => {
		if (++reads === 1) {
			return {
				supported: true,
				windows: [{ kind: "weekly", usedPercent: 100 }],
			};
		}
		return new Promise<ProviderUsage>((resolve) => {
			finish = resolve;
		});
	});
	assert.equal((await tracker.quotaFor(MEMBER, false)).exhausted, true);
	t.mock.timers.tick(fiveMinutes);
	const pending = tracker.quotaFor(MEMBER, false);
	const duplicate = tracker.quotaFor(MEMBER, false);
	assert.equal(calls.count, 2, "concurrent reads share the recovery fetch");
	assert.ok(finish);
	finish(OK_USAGE);
	assert.equal((await pending).available, true);
	assert.equal((await duplicate).exhausted, undefined);
});

void test("quotaFor: exhausted status survives consecutive usage failures and their cooldowns", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now });
	let fail = false;
	const { tracker, calls } = trackerOf(async () => {
		if (fail) {
			throw new OAuthEndpointError("limited", 429, undefined, 60_000);
		}
		return { supported: true, windows: [{ kind: "weekly", usedPercent: 100 }] };
	});
	await tracker.quotaFor(MEMBER, false);
	t.mock.timers.tick(fiveMinutes);
	fail = true;
	const failed = await tracker.quotaFor(MEMBER, false);
	assert.equal(failed.exhausted, true);
	assert.equal(failed.urgency, 0);
	assert.equal((await tracker.quotaFor(MEMBER, false)).exhausted, true);
	assert.equal(calls.count, 2, "live cooldown is respected");
});

void test("quotaFor: inference invalidation preserves exhausted model lanes through failed refresh", async () => {
	let fail = false;
	const { tracker, calls } = trackerOf(async () => {
		if (fail) {
			throw new Error("offline");
		}
		return {
			supported: true,
			windows: [{ kind: "weekly", scope: "opus", usedPercent: 100 }],
		};
	});
	await tracker.quotaFor(MEMBER, false);
	tracker.expire(MEMBER.provider, MEMBER.account);
	fail = true;
	assert.equal(
		(await tracker.quotaFor({ ...MEMBER, model: "claude-sonnet-5" }, false))
			.exhausted,
		undefined,
	);
	assert.equal((await tracker.quotaFor(MEMBER, false)).exhausted, true);
	tracker.expire(MEMBER.provider, MEMBER.account);
	assert.equal((await tracker.quotaFor(MEMBER, false)).exhausted, true);
	assert.equal(
		calls.count,
		2,
		"inference expiration does not bypass the usage-endpoint cooldown",
	);
});

void test("quotaFor: repeated failed recovery attempts retain exhaustion until a successful lookup", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now });
	let used = 100;
	let fail = false;
	const { tracker, calls } = trackerOf(async () => {
		if (fail) {
			throw new Error("offline");
		}
		return {
			supported: true,
			windows: [{ kind: "weekly", usedPercent: used }],
		};
	});
	await tracker.quotaFor(MEMBER, false);
	fail = true;
	for (let i = 0; i < 3; i++) {
		t.mock.timers.tick(fiveMinutes);
		assert.equal((await tracker.quotaFor(MEMBER, false)).exhausted, true);
		assert.equal(calls.count, i + 2);
	}
	fail = false;
	used = 0;
	t.mock.timers.tick(fiveMinutes);
	assert.equal((await tracker.quotaFor(MEMBER, false)).exhausted, undefined);
});

void test("displaySnapshotFor: a rate limit with no prior success still throws (nothing to fall back to)", async () => {
	const error = new OAuthEndpointError(
		"claude usage token endpoint error (HTTP 429)",
		429,
		undefined,
		60_000,
	);
	const { tracker } = trackerOf(() => Promise.reject(error));
	await assert.rejects(
		tracker.displaySnapshotFor("claude", "a1", false),
		error,
	);
});

void test("quotaFor: normalized urgency uses total duration, never guesses from time to reset", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now });
	const hour = 3_600_000;
	const score = async (
		duration: number | undefined,
		left?: number,
		used = 0,
	) => {
		const { tracker } = trackerOf(async () => ({
			supported: true,
			windows: [
				{
					kind: "other",
					usedPercent: used,
					...(left === undefined ? {} : { resetsAt: now + left }),
					...(duration === undefined ? {} : { durationMs: duration }),
				},
			],
		}));
		return (await tracker.quotaFor(MEMBER, true)).urgency;
	};
	for (const length of [3, 5, 7 * 24]) {
		assert.equal(await score(length * hour, length * hour), 1);
		assert.equal(await score(length * hour, (length * hour) / 2), 2);
	}
	const earlier = await score(24 * hour, 6 * hour - 1);
	const exact = await score(24 * hour, 6 * hour);
	const later = await score(24 * hour, 6 * hour + 1);
	assert.equal(exact, 4);
	assert.ok(earlier > exact && exact > later && earlier - later < 0.000001);
	for (const duration of [undefined, 0, NaN, Infinity]) {
		for (const left of [-1, 6 * hour - 1, 6 * hour + 1]) {
			assert.equal(await score(duration, left, 25), 0.75);
		}
	}
	assert.equal(await score(hour, undefined, 25), 0.75);
	assert.equal(await score(hour, -1), 1000);
	assert.equal(await score(hour, -1, 100), 0);
});

void test("Antigravity grouped pools respect exhausted concrete variant quotas", async () => {
	const usage: ProviderUsage = {
		supported: true,
		windows: [
			{ kind: "other", scope: "gemini-4-argon-high", usedPercent: 100 },
			{ kind: "other", scope: "claude-opus-5-5-medium", usedPercent: 20 },
		],
	};
	const tracker = new PoolUsageTracker(() => async () => usage);
	const member = {
		provider: "antigravity" as const,
		account: "test",
		model: "gemini-4-argon",
	};
	assert.equal((await tracker.quotaFor(member, false)).available, false);
	assert.equal(
		(await tracker.quotaFor({ ...member, model: "claude-opus-5-5" }, false))
			.available,
		true,
	);
});

void test("shared Antigravity Gemini quotas also constrain Argon and retain explicit extra limits", async () => {
	const tracker = new PoolUsageTracker(() => async () => ({
		supported: true,
		windows: [
			{ kind: "weekly", scope: "Gemini Models", usedPercent: 100 },
			{ kind: "session", scope: "Claude and GPT models", usedPercent: 100 },
			{ kind: "weekly", scope: "Gemini 4 Argon", usedPercent: 33 },
		],
	}));
	const member = {
		provider: "antigravity" as const,
		account: "test",
		model: "gemini-3.8-flash",
	};
	assert.equal((await tracker.quotaFor(member, false)).available, false);
	assert.equal(
		(await tracker.quotaFor({ ...member, model: "claude-opus-5-5" }, false))
			.available,
		false,
	);
	assert.equal(
		(await tracker.quotaFor({ ...member, model: "gpt-oss-120b" }, false))
			.available,
		false,
	);
	assert.equal(
		(await tracker.quotaFor({ ...member, model: "gemini-4-argon" }, false))
			.available,
		false,
	);
});

void test("display snapshots preserve timestamps across failure/expiry and leave routing snapshots untouched", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now });
	let failed = false;
	const raw: ProviderUsage = {
		supported: true,
		windows: [{ kind: "weekly", usedPercent: 100 }],
	};
	const { tracker, calls } = trackerOf(async () => {
		if (failed) {
			throw new OAuthEndpointError(
				"synthetic private error",
				429,
				undefined,
				10,
			);
		}
		return raw;
	});
	const first = await tracker.displaySnapshotFor(
		MEMBER.provider,
		MEMBER.account,
		false,
	);
	assert.equal(first.stale, false);
	assert.equal(first.fetchedAt, now);
	assert.equal(first.staleAt, now + fiveMinutes);
	assert.equal((await tracker.quotaFor(MEMBER, false)).exhausted, true);
	assert.notEqual(first, raw);
	assert.equal("fetchedAt" in raw, false);
	t.mock.timers.tick(1);
	failed = true;
	tracker.expire(MEMBER.provider, MEMBER.account);
	const second = await tracker.displaySnapshotFor(
		MEMBER.provider,
		MEMBER.account,
		false,
	);
	assert.equal(second.fetchedAt, first.fetchedAt);
	assert.equal(second.stale, true);
	assert.equal(second.refreshFailed, true);
	assert.equal(second.retryAt, Date.now() + 10);
	assert.equal("error" in second, false);
	assert.equal((await tracker.quotaFor(MEMBER, false)).exhausted, true);
	assert.deepEqual(
		await tracker.displaySnapshotFor(MEMBER.provider, MEMBER.account, true),
		second,
	);
	assert.equal(calls.count, 2);
	t.mock.timers.tick(10);
	const third = await tracker.displaySnapshotFor(
		MEMBER.provider,
		MEMBER.account,
		false,
	);
	assert.equal(third.fetchedAt, first.fetchedAt);
	assert.equal(third.stale, true);
	t.mock.timers.tick(10);
	failed = false;
	const recovered = await tracker.displaySnapshotFor(
		MEMBER.provider,
		MEMBER.account,
		false,
	);
	assert.equal(recovered.stale, false);
	assert.equal(recovered.refreshFailed, false);
	assert.equal(recovered.retryAt, undefined);
	assert.equal(recovered.fetchedAt, Date.now());
	assert.deepEqual(raw, {
		supported: true,
		windows: [{ kind: "weekly", usedPercent: 100 }],
	});
});

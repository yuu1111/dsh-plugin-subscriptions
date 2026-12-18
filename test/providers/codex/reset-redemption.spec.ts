import assert from "node:assert/strict";
import test from "node:test";
import type { ProviderUsage } from "../../../src/core/usage-types.js";
import { ResetRedemption } from "../../../src/providers/codex/reset-redemption.js";
import { consumeCodexResetCredit } from "../../../src/providers/codex/usage.js";
import { noop } from "../../support/noop.js";
import { requestBody, requestUrl } from "../../support/request-info.js";

function usage(percent = 90): ProviderUsage {
	return {
		supported: true,
		plan: "plus",
		windows: [
			{ kind: "weekly", usedPercent: percent, resetsAt: Date.now() + 60000 },
		],
		resetCredits: [
			{ id: "later", expiresAt: Date.now() + 60000 },
			{ id: "first", expiresAt: Date.now() + 30000 },
		],
	};
}

const signal = new AbortController().signal;

void test("an exhausted 5-hour window permits a Plus reset with the selected expiring credit", async () => {
	const snapshot = usage(35);
	snapshot.windows?.push({
		kind: "session",
		usedPercent: 100,
		resetsAt: Date.now() + 60_000,
	});
	const service = new ResetRedemption(
		async () => snapshot,
		async () => "reset",
		noop,
		noop,
	);
	const confirmation = await service.prepare("a", signal);
	assert.equal(confirmation.weeklyUsedPercent, 35);
	assert.equal(confirmation.sessionUsedPercent, 100);
	assert.equal(confirmation.basis, "sessionExhausted");
});

void test("reconfirmation cannot use a different credit or a changed plan", async () => {
	let snapshot = usage(20);
	snapshot.windows?.push({
		kind: "session",
		usedPercent: 100,
		resetsAt: Date.now() + 60_000,
	});
	const consume = test.mock.fn(async () => "reset" as const);
	const service = new ResetRedemption(
		async () => snapshot,
		consume,
		noop,
		noop,
	);
	const confirmation = await service.prepare("a", signal);
	snapshot.resetCredits = [
		{ id: "first", expiresAt: Date.now() + 4 * 86_400_000 },
		{ id: "new", expiresAt: Date.now() + 10_000 },
	];
	await assert.rejects(
		service.redeem("a", confirmation.ticket, signal),
		/expiring within 3 days/,
	);
	snapshot = usage();
	const next = await service.prepare("a", signal);
	snapshot.plan = "pro";
	await assert.rejects(
		service.redeem("a", next.ticket, signal),
		/coverage changed/,
	);
	assert.equal(consume.mock.callCount(), 0);
});

void test("Go redemption only closes its account-wide monthly window", async () => {
	const snapshot = usage();
	snapshot.plan = "go";
	snapshot.windows?.push({
		kind: "other",
		usedPercent: 85,
		resetsAt: Date.now() + 60_000,
		durationMs: 30 * 86_400_000,
	});
	const restored: string[][] = [];
	const service = new ResetRedemption(
		async () => snapshot,
		async () => "reset",
		noop,
		(_account, _at, kinds) => {
			restored.push([...kinds]);
		},
	);
	const confirmation = await service.prepare("a", signal);
	assert.equal(confirmation.monthlyUsedPercent, 85);
	assert.equal(confirmation.weeklyUsedPercent, undefined);
	assert.equal(await service.redeem("a", confirmation.ticket, signal), "reset");
	assert.deepEqual(restored, [["monthly"]]);
});

void test("a confirmed no-op does not record a reset or block future confirmations", async (t) => {
	const consume = t.mock.method(globalThis, "fetch", async () =>
		Response.json({ code: "nothing_to_reset" }),
	);
	const redeemed = t.mock.fn();
	const service = new ResetRedemption(
		async () => usage(),
		(_account, credit, request, signal) =>
			consumeCodexResetCredit(session, credit, request, signal),
		noop,
		redeemed,
	);
	const confirmation = await service.prepare("a", signal);
	assert.equal(
		await service.redeem("a", confirmation.ticket, signal),
		"nothing_to_reset",
	);
	assert.equal(redeemed.mock.callCount(), 0);
	assert.equal(consume.mock.callCount(), 1);
	await service.prepare("a", signal);
});

void test("manual reset blocks low/missing usage and selects earliest expiry", async () => {
	let snapshot = usage(79);
	const calls: string[] = [];
	const service = new ResetRedemption(
		async () => snapshot,
		async (_, id) => {
			calls.push(id);
			return "reset";
		},
		noop,
		noop,
	);
	await assert.rejects(service.prepare("a", signal), /80%/);
	snapshot = usage();
	const confirmation = await service.prepare("a", signal);
	await service.redeem("a", confirmation.ticket, signal);
	assert.deepEqual(calls, ["first"]);
	await assert.rejects(
		service.redeem("a", confirmation.ticket, signal),
		/expired/,
	);
	snapshot = { supported: true, plan: "plus" };
	await assert.rejects(service.prepare("a", signal), /80%/);
});

void test("manual reset rechecks usage, binds account and parks uncertain submissions", async () => {
	let snapshot = usage();
	let calls = 0;
	const service = new ResetRedemption(
		async () => snapshot,
		async () => {
			calls++;
			throw new Error("timeout");
		},
		noop,
		noop,
	);
	let confirmation = await service.prepare("a", signal);
	await assert.rejects(
		service.redeem("b", confirmation.ticket, signal),
		/expired/,
	);
	confirmation = await service.prepare("a", signal);
	snapshot = usage(10);
	await assert.rejects(service.redeem("a", confirmation.ticket, signal), /80%/);
	assert.equal(calls, 0);
	snapshot = usage();
	confirmation = await service.prepare("a", signal);
	await assert.rejects(
		service.redeem("a", confirmation.ticket, signal),
		/could not be confirmed/,
	);
	await assert.rejects(service.prepare("a", signal), /uncertain/);
	assert.equal(calls, 1);
});

void test("expired confirmation and removed credit never submit a reset", async (t) => {
	let snapshot = usage();
	let calls = 0;
	const service = new ResetRedemption(
		async () => snapshot,
		async () => {
			calls++;
			return "reset";
		},
		noop,
		noop,
	);
	t.mock.timers.enable({ apis: ["Date"], now: 1000 });
	snapshot = usage();
	const expired = await service.prepare("a", signal);
	t.mock.timers.tick(60_001);
	await assert.rejects(service.redeem("a", expired.ticket, signal), /expired/);
	snapshot = usage();
	const removed = await service.prepare("a", signal);
	snapshot.resetCredits = [];
	await assert.rejects(
		service.redeem("a", removed.ticket, signal),
		/no longer available/,
	);
	assert.equal(calls, 0);
});

void test("in-flight redemption blocks another confirmation and invalidates usage once", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 1000 });
	const redeemed: [string, number][] = [];
	let release!: () => void;
	const pending = new Promise<void>((resolve) => {
		release = resolve;
	});
	let invalidations = 0;
	let calls = 0;
	const service = new ResetRedemption(
		async () => usage(),
		async () => {
			calls++;
			await pending;
			return "reset";
		},
		() => {
			invalidations++;
		},
		(account, at) => {
			redeemed.push([account, at]);
		},
	);
	const confirmation = await service.prepare("a", signal);
	const redemption = service.redeem("a", confirmation.ticket, signal);
	await assert.rejects(service.prepare("a", signal), /pending/);
	await assert.rejects(
		service.redeem("a", confirmation.ticket, signal),
		/expired/,
	);
	assert.deepEqual(redeemed, []);
	t.mock.timers.tick(100);
	release();
	await redemption;
	assert.deepEqual(redeemed, [["a", 1100]]);
	assert.equal(calls, 1);
	assert.equal(invalidations, 1);
});

const session = {
	accessToken: "fake",
	refreshToken: "fake",
	accountId: "a",
	expiresAt: 0,
};

void test("unexpected consume responses are not silently accepted or retried", async (t) => {
	const consume = t.mock.method(globalThis, "fetch", async () =>
		Response.json({ code: "unknown" }),
	);
	await assert.rejects(
		consumeCodexResetCredit(session, "credit", "request", signal),
		/not confirmed/,
	);
	assert.equal(consume.mock.callCount(), 1);
});

void test("consume request is single POST with explicit credit and request IDs", async (t) => {
	const consume = t.mock.method(globalThis, "fetch", async () =>
		Response.json({ code: "reset" }),
	);
	await consumeCodexResetCredit(session, "credit", "request", signal);
	assert.equal(consume.mock.callCount(), 1);
	const [call] = consume.mock.calls;
	assert.ok(call);
	const [url, init] = call.arguments;
	assert.ok(url);
	assert.equal(
		requestUrl(url),
		"https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume",
	);
	assert.equal(init?.method, "POST");
	assert.equal(init?.signal, signal);
	assert.deepEqual(JSON.parse(requestBody(init)), {
		credit_id: "credit",
		redeem_request_id: "request",
	});
});

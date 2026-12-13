import assert from "node:assert/strict";
import { test } from "node:test";
import { LlmError } from "@deepseek-ai/dsh-llm";
import { ACCOUNT_SUSPENDED_CODE } from "../../../src/core/errors.js";
import {
	AUTH_COOLDOWN_MS,
	accountKey,
	classifyPoolFailure,
	DEFAULT_QUOTA_COOLDOWN_MS,
	memberKey,
	PoolHealthRegistry,
	TRANSIENT_COOLDOWN_MS,
} from "../../../src/providers/pool/health.js";

void test("classifyPoolFailure: quota and rate-limit cool the whole account (account-level quota)", () => {
	assert.deepEqual(
		classifyPoolFailure(new LlmError("quota", "QUOTA"), "codex"),
		{
			action: "switch",
			cooldownMs: DEFAULT_QUOTA_COOLDOWN_MS,
			reason: "QUOTA",
			scope: "account",
		},
	);
	assert.deepEqual(
		classifyPoolFailure(new LlmError("limited", "RATE_LIMIT"), "grok"),
		{
			action: "switch",
			cooldownMs: DEFAULT_QUOTA_COOLDOWN_MS,
			reason: "RATE_LIMIT",
			scope: "account",
		},
	);
});

void test("classifyPoolFailure: claude quota failures stay member-scoped (per-model lanes)", () => {
	assert.deepEqual(
		classifyPoolFailure(new LlmError("quota", "QUOTA"), "claude"),
		{
			action: "switch",
			cooldownMs: DEFAULT_QUOTA_COOLDOWN_MS,
			reason: "QUOTA",
			scope: "member",
		},
	);
});

void test("classifyPoolFailure: an Antigravity quota parks only the exhausted model", () => {
	const error = new LlmError("quota", "RATE_LIMIT", {
		providerRetryAfterMs: 35 * 3_600_000,
	});
	assert.deepEqual(classifyPoolFailure(error, "antigravity"), {
		action: "switch",
		cooldownMs: 35 * 3_600_000,
		reason: "RATE_LIMIT",
		scope: "member",
	});
});

void test("classifyPoolFailure: the provider retry-after wins over the default cooldown", () => {
	const error = new LlmError("slow down", "RATE_LIMIT", {
		providerRetryAfterMs: 42_000,
	});
	assert.deepEqual(classifyPoolFailure(error, "codex"), {
		action: "switch",
		cooldownMs: 42_000,
		reason: "RATE_LIMIT",
		scope: "account",
	});
});

void test("classifyPoolFailure: auth failures park the account until re-login", () => {
	for (const code of [
		"AUTH",
		"INVALID_CREDENTIAL",
		"MISSING_CREDENTIAL",
	] as const) {
		assert.deepEqual(
			classifyPoolFailure(new LlmError("denied", code), "claude"),
			{
				action: "switch",
				cooldownMs: AUTH_COOLDOWN_MS,
				reason: code,
				scope: "account",
			},
		);
	}
});

void test("classifyPoolFailure: a suspended account parks the whole account like an auth failure", () => {
	const error = LlmError.fromFailure({
		message: "account suspended",
		code: ACCOUNT_SUSPENDED_CODE,
	});
	assert.equal(error.code, "ACCOUNT_SUSPENDED");
	assert.deepEqual(classifyPoolFailure(error, "antigravity"), {
		action: "switch",
		cooldownMs: AUTH_COOLDOWN_MS,
		reason: "ACCOUNT_SUSPENDED",
		scope: "account",
	});
	assert.deepEqual(classifyPoolFailure(error, "claude"), {
		action: "switch",
		cooldownMs: AUTH_COOLDOWN_MS,
		reason: "ACCOUNT_SUSPENDED",
		scope: "account",
	});
});

void test("classifyPoolFailure: transient server failures cool the member briefly", () => {
	for (const code of ["SERVER", "TIMEOUT"] as const) {
		assert.deepEqual(classifyPoolFailure(new LlmError("oops", code), "codex"), {
			action: "switch",
			cooldownMs: TRANSIENT_COOLDOWN_MS,
			reason: code,
			scope: "member",
		});
	}
});

void test("classifyPoolFailure: transport failures switch without a health record", () => {
	assert.deepEqual(
		classifyPoolFailure(new LlmError("dns", "TRANSPORT"), "codex"),
		{ action: "switch" },
	);
});

void test("classifyPoolFailure: an empty completion switches without a health record", () => {
	assert.deepEqual(
		classifyPoolFailure(new LlmError("empty", "EMPTY_RESPONSE"), "codex"),
		{ action: "switch" },
	);
});

void test("classifyPoolFailure: plan/model availability switches the member", () => {
	for (const code of ["HTTP_402", "HTTP_404"] as const) {
		assert.deepEqual(
			classifyPoolFailure(new LlmError("unavailable", code), "codex"),
			{
				action: "switch",
				cooldownMs: TRANSIENT_COOLDOWN_MS,
				reason: code,
				scope: "member",
			},
		);
	}
});

void test("classifyPoolFailure: request-fault and unknown failures rethrow", () => {
	for (const code of [
		"CONTEXT_WINDOW_EXCEEDED",
		"ABORTED",
		"HTTP_400",
	] as const) {
		assert.deepEqual(
			classifyPoolFailure(new LlmError("bad request", code), "codex"),
			{ action: "throw" },
		);
	}
	assert.deepEqual(classifyPoolFailure(new Error("plain"), "codex"), {
		action: "throw",
	});
	assert.deepEqual(classifyPoolFailure("string failure", "codex"), {
		action: "throw",
	});
});

void test("PoolHealthRegistry: members cool down and recover on expiry", (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 1000 });
	const registry = new PoolHealthRegistry();
	const key = memberKey("codex", "a1", "gpt-5.4");
	assert.equal(registry.isAvailable(key), true);
	registry.markUnavailable(key, 5000, "QUOTA");
	t.mock.timers.setTime(5999);
	assert.equal(registry.isAvailable(key), false);
	t.mock.timers.setTime(6000);
	assert.equal(registry.isAvailable(key), true);
});

void test("PoolHealthRegistry: a longer existing cooldown wins", (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 0 });
	const registry = new PoolHealthRegistry();
	const key = memberKey("claude", "a1", "claude-sonnet-5");
	registry.markUnavailable(key, 10_000, "QUOTA");
	registry.markUnavailable(key, 1000, "SERVER");
	assert.equal(registry.isAvailable(key, 5000), false);
	assert.equal(registry.isAvailable(key, 10_000), true);
});

void test("PoolHealthRegistry: an account-wide record parks every member of the account only", (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 0 });
	const registry = new PoolHealthRegistry();
	registry.markUnavailable(accountKey("codex", "a1"), 60_000, "RATE_LIMIT");
	t.mock.timers.setTime(1000);
	assert.equal(registry.isMemberAvailable("codex", "a1", "gpt-5.4"), false);
	assert.equal(
		registry.isMemberAvailable("codex", "a1", "gpt-5.4-mini"),
		false,
	);
	assert.equal(registry.isMemberAvailable("codex", "a2", "gpt-5.4"), true);
	assert.equal(
		registry.isMemberAvailable("claude", "a1", "claude-sonnet-5"),
		true,
	);
	t.mock.timers.setTime(60_000);
	assert.equal(registry.isMemberAvailable("codex", "a1", "gpt-5.4"), true);
});

void test("PoolHealthRegistry: earliestRecovery reports the soonest expiry among the given keys", (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 0 });
	const registry = new PoolHealthRegistry();
	const keys = new Set([
		memberKey("codex", "a1", "a"),
		memberKey("claude", "a1", "b"),
	]);
	assert.equal(registry.earliestRecovery(keys), undefined);
	registry.markUnavailable(memberKey("codex", "a1", "a"), 9000, "QUOTA");
	registry.markUnavailable(memberKey("claude", "a1", "b"), 3000, "QUOTA");
	assert.equal(registry.earliestRecovery(keys), 3000);
	t.mock.timers.setTime(3000);
	assert.equal(registry.earliestRecovery(keys), 9000);
	t.mock.timers.setTime(5000);
	assert.equal(registry.earliestRecovery(keys), 9000);
});

void test("PoolHealthRegistry: earliestRecovery ignores records outside the given keys", (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 0 });
	const registry = new PoolHealthRegistry();
	registry.markUnavailable(
		memberKey("grok", "a1", "other-pool-member"),
		1000,
		"QUOTA",
	);
	registry.markUnavailable(memberKey("codex", "a1", "a"), 9000, "QUOTA");
	const keys = new Set([
		memberKey("codex", "a1", "a"),
		accountKey("codex", "a1"),
	]);
	assert.equal(registry.earliestRecovery(keys), 9000);
});

void test("PoolHealthRegistry: earliestRecoveryRecord names the key and the reason that parked it", (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 0 });
	const registry = new PoolHealthRegistry();
	const keys = new Set([
		memberKey("codex", "a1", "a"),
		accountKey("codex", "a2"),
	]);
	assert.equal(registry.earliestRecoveryRecord(keys), undefined);
	registry.markUnavailable(memberKey("codex", "a1", "a"), 9000, "SERVER");
	registry.markUnavailable(accountKey("codex", "a2"), 3000, "AUTH");
	assert.deepEqual(registry.earliestRecoveryRecord(keys), {
		key: accountKey("codex", "a2"),
		unavailableUntil: 3000,
		reason: "AUTH",
	});
	assert.deepEqual(registry.earliestRecoveryRecord(keys, 5000), {
		key: memberKey("codex", "a1", "a"),
		unavailableUntil: 9000,
		reason: "SERVER",
	});
});

void test("PoolHealthRegistry: clear drops one account, or the whole provider when no account is given", (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 0 });
	const registry = new PoolHealthRegistry();
	registry.markUnavailable(memberKey("codex", "a1", "a"), 60_000, "AUTH");
	registry.markUnavailable(accountKey("codex", "a1"), 60_000, "AUTH");
	registry.markUnavailable(memberKey("codex", "a2", "a"), 60_000, "AUTH");
	registry.markUnavailable(memberKey("claude", "a1", "c"), 60_000, "AUTH");
	registry.clear("codex", "a1");
	assert.equal(registry.isMemberAvailable("codex", "a1", "a"), true);
	assert.equal(registry.isMemberAvailable("codex", "a2", "a"), false);
	registry.clear("codex");
	assert.equal(registry.isMemberAvailable("codex", "a2", "a"), true);
	assert.equal(registry.isMemberAvailable("claude", "a1", "c"), false);
});

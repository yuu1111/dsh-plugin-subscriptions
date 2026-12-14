import assert from "node:assert/strict";
import { test } from "node:test";
import { LlmError } from "@deepseek-ai/dsh-llm";
import { accountKeyOf } from "../../../src/auth/account-resolve.js";
import type {
	ClaudeSession,
	CodexSession,
} from "../../../src/auth/session-types.js";
import {
	getAccountSession,
	listAccounts,
	saveAccountSession,
} from "../../../src/auth/store.js";
import { AccountTokenManager } from "../../../src/providers/base/accounts.js";
import { TokenManager } from "../../../src/providers/base/token-manager.js";
import { accountHome, fixtureAccounts } from "../../support/accounts.js";

function session(
	accountId: string,
	accessToken: string,
	expiresInMs = 3_600_000,
): CodexSession {
	return {
		accountId,
		accessToken,
		refreshToken: `${accessToken}-rt`,
		expiresAt: Date.now() + expiresInMs,
	};
}

async function harness(
	accounts: CodexSession[] = [],
	refresh: (current: CodexSession) => Promise<CodexSession> = (current) =>
		Promise.resolve({
			...current,
			accessToken: `${current.accessToken}-new`,
			expiresAt: Date.now() + 3_600_000,
		}),
) {
	accountHome();
	for (const account of accounts) {
		await saveAccountSession("codex", account.accountId, account);
	}
	const notified: string[] = [];
	const refreshes: string[] = [];
	const tokens = new AccountTokenManager<CodexSession>({
		provider: "codex",
		displayName: "Codex",
		makeOptions: () => ({
			preemptMs: 60_000,
			refresh: (current) => {
				refreshes.push(current.accountId);
				return refresh(current);
			},
			isPermanent: (error) =>
				error instanceof Error && error.message === "invalid_grant",
		}),
		onAccountRemoved: (account) => {
			notified.push(account);
		},
	});
	return { tokens, notified, refreshes };
}

void test("session() without an account serves the default (first) account", async () => {
	const { tokens } = await harness([
		session("a1", "at-1"),
		session("a2", "at-2"),
	]);
	assert.equal((await tokens.session()).accessToken, "at-1");
	assert.equal((await tokens.session("a2")).accessToken, "at-2");
});

void test("session() with no accounts throws MISSING_CREDENTIAL", async () => {
	const { tokens } = await harness();
	await assert.rejects(
		tokens.session(),
		(error: unknown) =>
			error instanceof LlmError && error.code === "MISSING_CREDENTIAL",
	);
});

void test("concurrent refreshes of one account coalesce; accounts refresh independently", async () => {
	const gate = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	const { tokens, refreshes } = await harness(
		[session("a1", "at-1", 1000), session("a2", "at-2", 1000)],
		async (current) => {
			if (current.accountId === "a1") {
				started.resolve();
				await gate.promise;
			}
			return session(current.accountId, `${current.accessToken}-new`);
		},
	);
	const pending = Promise.all([tokens.session("a1"), tokens.session("a1")]);
	await started.promise;
	let s3: CodexSession;
	try {
		s3 = await tokens.session("a2");
		assert.equal((await tokens.peek("a1"))?.accessToken, "at-1");
	} finally {
		gate.resolve();
	}
	const [s1, s2] = await pending;
	assert.equal(s1.accessToken, "at-1-new");
	assert.equal(s2.accessToken, "at-1-new");
	assert.equal(s3.accessToken, "at-2-new");
	assert.deepEqual(refreshes.sort(), ["a1", "a2"]);

	assert.equal(
		(await getAccountSession("codex", "a1"))?.accessToken,
		"at-1-new",
	);
	assert.equal(
		(await getAccountSession("codex", "a2"))?.accessToken,
		"at-2-new",
	);
});

void test("concurrent forced refreshes share one renewal even for a valid token", async () => {
	const load = Promise.withResolvers<CodexSession>();
	const saved: string[] = [];
	let refreshes = 0;
	const tokens = new TokenManager<CodexSession>({
		displayName: "Codex",
		preemptMs: 0,
		load: () => load.promise,
		refresh: async (current) => {
			refreshes += 1;
			return session(current.accountId, `new-${refreshes}`);
		},
		save: async (current) => {
			saved.push(current.accessToken);
		},
		isPermanent: () => false,
		remove: async () => assert.fail("unexpected removal"),
		onRemoved: () => assert.fail("unexpected notification"),
	});
	const pending = Promise.all([tokens.session(true), tokens.session(true)]);
	load.resolve(session("a1", "valid"));
	const refreshed = await pending;
	assert.deepEqual(
		refreshed.map(({ accessToken }) => accessToken),
		["new-1", "new-1"],
	);
	assert.equal(refreshes, 1);
	assert.deepEqual(saved, ["new-1"]);
});

void test("legacy and canonical keys share one expired-session refresh", async () => {
	const expired = {
		...session("workspace", "old", -1),
		emailAddress: "alice@example.com",
	};
	const canonicalKey = accountKeyOf("codex", expired);
	const { tokens, refreshes } = await harness([expired]);
	await saveAccountSession("codex", canonicalKey, expired);
	const [legacy, canonical, defaultSession] = await Promise.all([
		tokens.session("workspace"),
		tokens.session(canonicalKey),
		tokens.session(),
	]);
	assert.deepEqual(refreshes, ["workspace"]);
	assert.deepEqual(
		[legacy.accessToken, canonical.accessToken, defaultSession.accessToken],
		["old-new", "old-new", "old-new"],
	);
	assert.deepEqual(
		(await listAccounts("codex")).map(({ key }) => key),
		[canonicalKey],
	);
});

void test("a permanent refresh failure removes only that account and notifies once", async () => {
	const sibling = session("a2", "at-2");
	const { tokens, notified } = await harness(
		[session("a1", "at-1", 1000), sibling],
		() => Promise.reject(new Error("invalid_grant")),
	);
	await assert.rejects(
		tokens.session("a1"),
		(error: unknown) =>
			error instanceof LlmError && error.code === "INVALID_CREDENTIAL",
	);
	assert.deepEqual(notified, ["a1"]);
	assert.deepEqual(await listAccounts("codex"), [
		{ key: "a2", session: sibling },
	]);
	assert.equal((await tokens.session("a2")).accessToken, "at-2");
});

void test("Claude refresh uses the selected account key", async () => {
	const emailAddress = "alice@example.com";
	const sibling = {
		emailAddress: "bob@example.com",
		accessToken: "sibling",
		refreshToken: "other-rt",
		expiresAt: 0,
		scopes: "user:inference",
	};
	const tokens = fixtureAccounts<ClaudeSession>(
		"claude",
		{
			[sibling.emailAddress]: sibling,
			[emailAddress]: {
				...sibling,
				emailAddress,
				accessToken: "old",
				refreshToken: "rt",
			},
		},
		async (current) => ({
			...current,
			accessToken: `new-${current.refreshToken}`,
			expiresAt: Date.now() + 3_600_000,
		}),
	);
	await tokens.session(emailAddress);
	assert.deepEqual((await listAccounts("claude"))[0], {
		key: sibling.emailAddress,
		session: sibling,
	});
	assert.equal(
		(await getAccountSession("claude", emailAddress))?.accessToken,
		"new-rt",
	);
});

void test("peek and hasSession read without refreshing", async () => {
	const { tokens, refreshes } = await harness([session("a1", "at-1", 1000)]);
	assert.equal((await tokens.peek("a1"))?.accessToken, "at-1");
	assert.equal(await tokens.hasSession("a1"), true);
	assert.equal(await tokens.hasSession("nobody"), false);
	assert.deepEqual(refreshes, []);
});

void test("a permanent refresh failure keeps a session that a concurrent re-login just saved", async () => {
	const login = session("a1", "fresh-login");
	const { tokens, notified } = await harness(
		[session("a1", "stale", -1)],
		async () => {
			await saveAccountSession("codex", "a1", login);
			throw new Error("invalid_grant");
		},
	);
	assert.deepEqual(await tokens.session("a1"), login);
	assert.deepEqual(notified, []);
	assert.deepEqual(await getAccountSession("codex", "a1"), login);
});

void test("a permanent refresh failure still removes the account when nothing replaced it", async () => {
	const { tokens, notified } = await harness([session("a1", "stale", -1)], () =>
		Promise.reject(new Error("invalid_grant")),
	);
	await assert.rejects(
		tokens.session("a1"),
		(error: unknown) =>
			error instanceof LlmError && error.code === "INVALID_CREDENTIAL",
	);
	assert.deepEqual(notified, ["a1"]);
	assert.deepEqual(await listAccounts("codex"), []);
});

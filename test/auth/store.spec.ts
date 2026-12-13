import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { LlmError } from "@deepseek-ai/dsh-llm";
import { accountKeyOf } from "../../src/auth/account-resolve.js";
import type {
	ClaudeSession,
	CodexSession,
} from "../../src/auth/session-types.js";
import {
	deleteAccountSession,
	getAccountSession,
	listAccounts,
	resolveAccountKey,
	saveAccountSession,
	setDefaultAccount,
} from "../../src/auth/store.js";
import { authFilePath, loadStore } from "../../src/auth/store-read.js";
import { defined } from "../../src/core/defined.js";
import { isRecord } from "../../src/core/is-record.js";
import { AccountTokenManager } from "../../src/providers/base/accounts.js";
import { accountHome } from "../support/accounts.js";

function readStoreFile(path: string): Record<string, unknown> {
	const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
	assert.ok(isRecord(parsed), "the store file must hold a JSON object");
	return parsed;
}

function storePath(): string {
	const path = join(accountHome(), "plugins", "subscriptions", "auth.json");
	mkdirSync(dirname(path), { recursive: true });
	return path;
}

const CODEX: CodexSession = {
	accessToken: "codex-at",
	refreshToken: "codex-rt",
	expiresAt: Date.now() + 3600_000,
	accountId: "acct-1",
};

const CLAUDE: ClaudeSession = {
	accessToken: "claude-at",
	refreshToken: "claude-rt",
	expiresAt: Date.now() + 3600_000,
	scopes: "user:inference",
	emailAddress: "alice@example.com",
};

void test("accountKeyOf keys on the stable identity", () => {
	assert.equal(accountKeyOf("codex", CODEX), "acct-1");
	assert.equal(accountKeyOf("claude", CLAUDE), "alice@example.com");
	assert.match(
		accountKeyOf("claude", { ...CLAUDE, emailAddress: undefined }),
		/^token-[0-9a-f]{16}$/,
	);
});

function codexUser(user: string, field = "chatgpt_user_id"): CodexSession {
	const payload = { "https://api.openai.com/auth": { [field]: user } };
	return {
		...CODEX,
		idToken: `header.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`,
	};
}

void test("Codex keys distinguish workspace users, remain stable and tolerate legacy claims", () => {
	const alice = codexUser("alice");
	assert.notEqual(
		accountKeyOf("codex", alice),
		accountKeyOf("codex", codexUser("bob")),
	);
	assert.equal(
		accountKeyOf("codex", alice),
		accountKeyOf("codex", codexUser("alice", "user_id")),
	);
	assert.equal(
		accountKeyOf("codex", alice),
		accountKeyOf("codex", {
			...alice,
			refreshToken: "rotated",
			emailAddress: "new@example.com",
		}),
	);
	assert.notEqual(
		accountKeyOf("codex", alice),
		accountKeyOf("codex", { ...alice, accountId: "other-workspace" }),
	);
	assert.equal(
		accountKeyOf("codex", { ...CODEX, idToken: "malformed" }),
		CODEX.accountId,
	);
	assert.equal(
		accountKeyOf("codex", { ...CODEX, emailAddress: " ALICE@example.com " }),
		accountKeyOf("codex", { ...CODEX, emailAddress: "alice@example.com" }),
	);
});

void test("Codex keeps a workspace key until that account is refreshed", async () => {
	const path = storePath();
	const alice = codexUser("alice");
	const bob = codexUser("bob");
	const a = accountKeyOf("codex", alice);
	const b = accountKeyOf("codex", bob);
	writeFileSync(
		path,
		JSON.stringify({
			codex: {
				default: CODEX.accountId,
				accounts: { [CODEX.accountId]: alice },
			},
		}),
	);
	assert.deepEqual(
		(await listAccounts("codex")).map((x) => x.key),
		[CODEX.accountId],
	);
	await saveAccountSession("codex", b, bob);
	assert.equal((await loadStore()).codex?.default, CODEX.accountId);
	await saveAccountSession("codex", CODEX.accountId, {
		...alice,
		refreshToken: "rotated",
	});
	assert.equal((await getAccountSession("codex", a))?.refreshToken, "rotated");
	assert.equal(
		(await getAccountSession("codex", b))?.refreshToken,
		bob.refreshToken,
	);
	assert.deepEqual(
		(await listAccounts("codex")).map((x) => x.key),
		[a, b],
	);
	await setDefaultAccount("codex", b);
	await setDefaultAccount("codex", CODEX.accountId);
	assert.equal((await loadStore()).codex?.default, a);
	await deleteAccountSession("codex", CODEX.accountId);
	assert.equal(await getAccountSession("codex", CODEX.accountId), undefined);
	assert.equal((await listAccounts("codex"))[0]?.key, b);
});

for (const via of ["login", "refresh"] as const) {
	void test(`Codex email fallback upgrades to user identity on ${via}`, async () => {
		accountHome();
		const emailSession = {
			...CODEX,
			emailAddress: " Alice@example.com ",
			accessToken: "old-expired",
		};
		const emailKey = accountKeyOf("codex", emailSession);
		await saveAccountSession("codex", emailKey, emailSession);
		const userSession = {
			...codexUser("alice-user"),
			emailAddress: "alice@example.com",
			accessToken: via,
		};
		const userKey = accountKeyOf("codex", userSession);
		await saveAccountSession(
			"codex",
			via === "refresh" ? emailKey : userKey,
			userSession,
		);
		const entry = defined((await loadStore()).codex, "codex entry is missing");
		assert.deepEqual(Object.keys(entry.accounts), [userKey]);
		assert.equal(entry.default, userKey);
		assert.equal(entry.accounts[userKey]?.accessToken, via);
		assert.equal(
			(await getAccountSession("codex", emailKey))?.accessToken,
			via,
		);
	});
}

void test("Codex upgrades a legacy workspace key on email re-login", async () => {
	const legacyPath = storePath();
	const legacyEmail = { ...CODEX, emailAddress: "alice@example.com" };
	writeFileSync(
		legacyPath,
		JSON.stringify({
			codex: {
				default: CODEX.accountId,
				accounts: { [CODEX.accountId]: legacyEmail },
			},
		}),
	);
	await saveAccountSession(
		"codex",
		accountKeyOf("codex", codexUser("alice-user")),
		{
			...codexUser("alice-user"),
			emailAddress: "alice@example.com",
			accessToken: "upgraded",
		},
	);
	assert.equal(
		(await getAccountSession("codex", CODEX.accountId))?.accessToken,
		"upgraded",
	);
	assert.equal(
		(await loadStore()).codex?.default,
		accountKeyOf("codex", codexUser("alice-user")),
	);
});

void test("rekeyed Codex manager survives last-account logout and canonical re-login", async () => {
	accountHome();
	const emailSession = {
		...CODEX,
		emailAddress: "alice@example.com",
		expiresAt: 0,
	};
	const emailKey = accountKeyOf("codex", emailSession);
	const upgraded = {
		...codexUser("alice-user"),
		emailAddress: emailSession.emailAddress,
	};
	const userKey = accountKeyOf("codex", upgraded);
	await saveAccountSession("codex", emailKey, emailSession);
	let refreshes = 0;
	let revoked = false;
	const notified: string[] = [];
	const tokens = new AccountTokenManager<CodexSession>({
		provider: "codex",
		displayName: "Codex",
		makeOptions: () => ({
			preemptMs: 60_000,
			refresh: async () => {
				refreshes += 1;
				if (revoked) {
					throw new Error("invalid_grant");
				}
				return { ...upgraded, accessToken: `refreshed-${refreshes}` };
			},
			isPermanent: (error) =>
				error instanceof Error && error.message === "invalid_grant",
		}),
		onAccountRemoved: (account) => {
			notified.push(account);
		},
	});
	const originalManager = tokens.tokensFor(emailKey);
	await tokens.session();
	assert.equal(
		(await getAccountSession("codex", userKey))?.accessToken,
		"refreshed-1",
	);
	assert.equal(refreshes, 1);
	assert.equal(
		tokens.tokensFor(userKey),
		originalManager,
		"rekey preserves the manager and its refresh lock",
	);
	assert.equal(await resolveAccountKey("codex", emailKey), userKey);

	await deleteAccountSession("codex", userKey);
	assert.equal(
		(await loadStore()).codex,
		undefined,
		"last logout removes provider and aliases",
	);
	await saveAccountSession("codex", userKey, {
		...upgraded,
		accessToken: "fresh-login",
	});
	assert.equal((await listAccounts("codex")).length, 1);
	assert.equal(await getAccountSession("codex", emailKey), undefined);
	assert.equal((await tokens.session()).accessToken, "fresh-login");
	assert.equal((await originalManager.peek())?.accessToken, "fresh-login");

	const refreshed = await Promise.all([
		tokens.session(undefined, true),
		tokens.session(userKey, true),
	]);
	assert.deepEqual(
		refreshed.map((value) => value.accessToken),
		["refreshed-2", "refreshed-2"],
	);
	assert.equal(refreshes, 2);
	assert.deepEqual(
		await listAccounts("codex"),
		[{ key: userKey, session: { ...upgraded, accessToken: "refreshed-2" } }],
		"subsequent saves use the current identity",
	);

	revoked = true;
	await assert.rejects(
		tokens.session(userKey, true),
		(error: unknown) =>
			error instanceof LlmError && error.code === "INVALID_CREDENTIAL",
	);
	assert.deepEqual(notified, [userKey]);
	assert.deepEqual(await listAccounts("codex"), []);
});

void test("reading a Codex store preserves distinct entries even when their identities collide", async () => {
	const path = storePath();
	const alice = codexUser("alice");
	const key = accountKeyOf("codex", alice);
	writeFileSync(
		path,
		JSON.stringify({
			codex: {
				default: CODEX.accountId,
				accounts: {
					[CODEX.accountId]: alice,
					[key]: { ...alice, refreshToken: "other" },
				},
			},
		}),
	);
	const entry = defined((await loadStore()).codex, "codex entry is missing");
	assert.equal(Object.keys(entry.accounts).length, 2);
	assert.equal(entry.default, CODEX.accountId);
	assert.equal(entry.accounts[key]?.refreshToken, "other");
});

void test("two providers refreshing at once both keep their session", async () => {
	accountHome();
	await Promise.all([
		saveAccountSession("codex", "acct-1", CODEX),
		saveAccountSession("claude", "alice@example.com", CLAUDE),
	]);
	const store = await loadStore();
	assert.equal(
		store.codex?.accounts["acct-1"]?.accessToken,
		CODEX.accessToken,
		"the codex session survived",
	);
	assert.equal(
		store.claude?.accounts["alice@example.com"]?.accessToken,
		CLAUDE.accessToken,
		"the claude session survived",
	);
});

void test("a logout concurrent with another provider’s save loses neither", async () => {
	accountHome();
	await saveAccountSession("codex", "acct-1", CODEX);
	await Promise.all([
		deleteAccountSession("codex", "acct-1"),
		saveAccountSession("claude", "alice@example.com", CLAUDE),
	]);
	const store = await loadStore();
	assert.equal(store.codex, undefined, "the logout was not undone");
	assert.equal(
		store.claude?.accounts["alice@example.com"]?.accessToken,
		CLAUDE.accessToken,
		"the concurrent save was not lost",
	);
});

void test("two accounts of one provider refreshing at once both survive", async () => {
	accountHome();
	await saveAccountSession("claude", "alice@example.com", CLAUDE);
	await Promise.all([
		saveAccountSession("claude", "alice@example.com", {
			...CLAUDE,
			accessToken: "alice-new",
		}),
		saveAccountSession("claude", "bob@example.com", {
			...CLAUDE,
			emailAddress: "bob@example.com",
		}),
	]);
	const accounts = await listAccounts("claude");
	assert.deepEqual(
		accounts.map((entry) => entry.key),
		["alice@example.com", "bob@example.com"],
	);
	assert.equal(accounts[0]?.session.accessToken, "alice-new");
});

void test("queued account updates keep the home selected at call time", async () => {
	const home = accountHome();
	await saveAccountSession("codex", CODEX.accountId, CODEX);
	const update = saveAccountSession("claude", "alice@example.com", CLAUDE);
	try {
		process.env.DSH_HOME = join(home, "other");
		await update;
		assert.deepEqual(await loadStore(), {});
	} finally {
		process.env.DSH_HOME = home;
	}
	assert.deepEqual(await getAccountSession("codex"), CODEX);
	assert.deepEqual(await getAccountSession("claude"), CLAUDE);
});

void test("writes to one path settle in call order", async () => {
	accountHome();
	const writes = [
		saveAccountSession("claude", "alice@example.com", {
			...CLAUDE,
			accessToken: "first",
		}),
		saveAccountSession("claude", "alice@example.com", {
			...CLAUDE,
			accessToken: "second",
		}),
		saveAccountSession("claude", "alice@example.com", {
			...CLAUDE,
			accessToken: "third",
		}),
	];
	await Promise.all(writes);
	const store = await loadStore();
	assert.equal(
		store.claude?.accounts["alice@example.com"]?.accessToken,
		"third",
		"the last caller wins",
	);
});

void test("the first account is the default; deleting it shifts the badge", async () => {
	accountHome();
	await saveAccountSession("claude", "alice@example.com", CLAUDE);
	await saveAccountSession("claude", "bob@example.com", {
		...CLAUDE,
		emailAddress: "bob@example.com",
	});
	assert.equal((await listAccounts("claude"))[0]?.key, "alice@example.com");
	assert.equal(
		(await getAccountSession("claude"))?.accessToken,
		CLAUDE.accessToken,
	);

	await setDefaultAccount("claude", "bob@example.com");
	assert.equal((await listAccounts("claude"))[0]?.key, "bob@example.com");

	await deleteAccountSession("claude", "bob@example.com");
	assert.equal((await listAccounts("claude"))[0]?.key, "alice@example.com");

	await setDefaultAccount("claude", "nobody@example.com").then(
		() => assert.fail("setDefault of an unknown account must throw"),
		(error: unknown) => assert.match(String(error), /no claude account/),
	);
});

void test("an old router auth file is neither loaded nor moved", async () => {
	const home = accountHome();
	const oldPath = join(home, "plugins", "router", "auth.json");
	const currentPath = join(home, "plugins", "subscriptions", "auth.json");
	const account = accountKeyOf("claude", CLAUDE);
	const saved = JSON.stringify({
		claude: { default: account, accounts: { [account]: CLAUDE } },
	});
	mkdirSync(dirname(oldPath), { recursive: true });
	writeFileSync(oldPath, saved, { mode: 0o600 });

	assert.equal(authFilePath(), currentPath);
	assert.deepEqual(await listAccounts("claude"), []);
	assert.equal(readFileSync(oldPath, "utf8"), saved);
	assert.equal(existsSync(currentPath), false);
});

void test("a single-account auth entry is rejected without overwriting credentials", async () => {
	const account = accountKeyOf("codex", CODEX);
	const unsupported =
		/"claude".*unsupported single-account format.*back up.*sign in again/i;
	for (const legacy of [CLAUDE, { ...CLAUDE, accounts: {} }]) {
		const path = storePath();
		const saved = JSON.stringify({
			codex: { default: account, accounts: { [account]: CODEX } },
			claude: legacy,
		});
		writeFileSync(path, saved, { mode: 0o600 });

		await assert.rejects(listAccounts("codex"), unsupported);
		await assert.rejects(
			saveAccountSession("codex", account, CODEX),
			unsupported,
		);
		assert.equal(readFileSync(path, "utf8"), saved);
	}
});

void test("saveAccountSession rejects an empty-token session before it can poison the store", async () => {
	accountHome();
	await saveAccountSession("codex", "acct-1", CODEX);
	const corrupt = {
		...CLAUDE,
		accessToken: "",
		refreshToken: "",
		expiresAt: 0,
	};
	await saveAccountSession("claude", "corrupt", corrupt).then(
		() => assert.fail("saving an empty-token session must throw"),
		(error: unknown) =>
			assert.match(
				String(error),
				/missing accessToken\/refreshToken\/expiresAt/,
			),
	);
	assert.equal(
		(await getAccountSession("codex"))?.accessToken,
		CODEX.accessToken,
	);
});

void test("one corrupt provider entry does not blind the other providers", async () => {
	const path = storePath();
	writeFileSync(
		path,
		JSON.stringify({
			codex: { default: "acct-1", accounts: { "acct-1": CODEX } },
			claude: {
				default: "corrupt",
				accounts: {
					corrupt: { accessToken: "", refreshToken: "", expiresAt: 0 },
				},
			},
		}),
		{ mode: 0o600 },
	);
	assert.equal((await listAccounts("codex")).length, 1);
	assert.equal((await listAccounts("claude")).length, 0);
	await saveAccountSession("codex", "acct-1", CODEX);
	const onDisk = readStoreFile(path);
	assert.equal(
		onDisk.claude,
		undefined,
		"the corrupt entry is dropped on the next write",
	);
});

void test("a valid account survives alongside a corrupt sibling of the same provider", async () => {
	const path = storePath();
	writeFileSync(
		path,
		JSON.stringify({
			codex: {
				default: "acct-1",
				accounts: {
					"acct-1": CODEX,
					corrupt: { accessToken: "", refreshToken: "", expiresAt: 0 },
				},
			},
		}),
		{ mode: 0o600 },
	);
	const entries = await listAccounts("codex");
	assert.deepEqual(
		entries.map((entry) => entry.key),
		["acct-1"],
		"only the valid account is listed",
	);
});

void test("Codex config references resolve by unique email or workspace ID, never ambiguously", async () => {
	accountHome();
	const alice = {
		...codexUser("alice-user"),
		emailAddress: "Alice@Example.com",
	};
	const aliceKey = accountKeyOf("codex", alice);
	await saveAccountSession("codex", aliceKey, alice);
	assert.equal(
		await resolveAccountKey("codex", "alice@example.com"),
		aliceKey,
		"login email resolves",
	);
	assert.equal(
		await resolveAccountKey("codex", CODEX.accountId),
		aliceKey,
		"sole workspace user resolves",
	);
	assert.equal(
		await resolveAccountKey("codex", aliceKey),
		aliceKey,
		"a real key is untouched",
	);
	assert.equal(
		await resolveAccountKey("codex", "nobody@example.com"),
		"nobody@example.com",
	);

	const bob = { ...codexUser("bob-user"), emailAddress: "bob@example.com" };
	await saveAccountSession("codex", accountKeyOf("codex", bob), bob);
	assert.equal(
		await resolveAccountKey("codex", CODEX.accountId),
		CODEX.accountId,
		"a shared workspace ID is ambiguous and stays unresolved",
	);
	assert.equal(
		await resolveAccountKey("codex", "bob@example.com"),
		accountKeyOf("codex", bob),
	);
	assert.equal(
		await resolveAccountKey("claude", "alice@example.com"),
		"alice@example.com",
		"other providers unchanged",
	);
});

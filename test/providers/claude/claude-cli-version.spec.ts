import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { type TestContext, test } from "node:test";
import type { GenerateOptions } from "@deepseek-ai/dsh-llm";
import { MessageId } from "@deepseek-ai/dsh-llm";
import type { ClaudeSession } from "../../../src/auth/session-types.js";
import type { FetchFn } from "../../../src/core/async.js";
import { noop } from "../../../src/core/noop.js";
import { AccountTokenManager } from "../../../src/providers/base/accounts.js";
import { presentedVersion } from "../../../src/providers/base/presented-version.js";
import { ClaudeAdapter } from "../../../src/providers/claude/adapter.js";
import { fetchClaudeModels } from "../../../src/providers/claude/catalog.js";
import {
	CLAUDE_CLI_FALLBACK_VERSION,
	claudeCliUserAgent,
	claudeCliVersionFloor,
} from "../../../src/providers/claude/cli-identity.js";
import {
	CLAUDE_CLI_VERSION_URL,
	ClaudeCliVersionCache,
} from "../../../src/providers/claude/cli-version.js";
import { fetchClaudeUsage } from "../../../src/providers/claude/usage.js";

const OLD_LOCAL = "2.1.1";
const NEWER = "9.0.0";
const session: ClaudeSession = {
	accessToken: "at",
	refreshToken: "rt",
	expiresAt: Date.now() + 3_600_000,
	scopes: "scope",
};

function tokens(): AccountTokenManager<ClaudeSession> {
	return new AccountTokenManager<ClaudeSession>({
		provider: "claude",
		displayName: "Test",
		makeOptions: () => ({
			preemptMs: 0,
			refresh: (s) => Promise.resolve(s),
			isPermanent: () => false,
		}),
		io: {
			list: () => Promise.resolve([{ key: "acct", session }]),
			get: () => Promise.resolve(session),
			save: () => Promise.resolve(),
			remove: () => Promise.resolve(),
		},
	});
}

function localCli(t: TestContext, version: () => string) {
	const probe = t.mock.method(childProcess, "execFileSync", () => version());
	syncBuiltinESMExports();
	t.after(() => {
		probe.mock.restore();
		syncBuiltinESMExports();
	});
	return probe;
}

void test("Claude Code version floor is the newer of the local CLI and the bundled fallback", (t) => {
	let version = OLD_LOCAL;
	localCli(t, () => version);
	assert.deepEqual(claudeCliVersionFloor(), {
		version: CLAUDE_CLI_FALLBACK_VERSION,
		source: "fallback",
	});
	version = NEWER;
	assert.deepEqual(claudeCliVersionFloor(), {
		version: NEWER,
		source: "local",
	});
});

void test("Claude Code falls back when local version probes fail or return no version", (t) => {
	let missing = true;
	localCli(t, () => {
		if (missing) {
			throw new Error("CLI not installed");
		}
		return "unknown";
	});
	const fallback = { version: CLAUDE_CLI_FALLBACK_VERSION, source: "fallback" };
	assert.deepEqual(claudeCliVersionFloor(), fallback);
	missing = false;
	assert.deepEqual(claudeCliVersionFloor(), fallback);
});

void test("Claude Code version lookup reads npm latest without credentials and never goes below the floor", async (t) => {
	let version = OLD_LOCAL;
	const probe = localCli(t, () => version);
	const registry = t.mock.method(globalThis, "fetch", async () =>
		Response.json({ version: "2.1.999" }),
	);
	const cache = new ClaudeCliVersionCache();
	assert.equal(
		probe.mock.callCount(),
		0,
		"the local CLI is probed lazily, not at construction",
	);
	assert.equal(cache.current(), undefined);
	assert.deepEqual(await Promise.all([cache.resolve(), cache.resolve()]), [
		"2.1.999",
		"2.1.999",
	]);
	assert.equal(probe.mock.callCount(), 1);
	assert.equal(registry.mock.callCount(), 1);
	const request = registry.mock.calls[0];
	assert.ok(request);
	const [url, init] = request.arguments;
	assert.equal(url, CLAUDE_CLI_VERSION_URL);
	assert.deepEqual(init?.headers, { accept: "application/json" });
	assert.equal(init?.redirect, "error");
	assert.deepEqual(cache.current(), { version: "2.1.999", source: "npm" });
	version = NEWER;
	const local = new ClaudeCliVersionCache();
	assert.equal(await local.resolve(), NEWER);
	assert.deepEqual(local.current(), { version: NEWER, source: "local" });
	version = OLD_LOCAL;
	registry.mock.mockImplementation(
		async () => new Response("", { status: 503 }),
	);
	const offline = new ClaudeCliVersionCache();
	assert.equal(await offline.resolve(), CLAUDE_CLI_FALLBACK_VERSION);
	assert.deepEqual(offline.current(), {
		version: CLAUDE_CLI_FALLBACK_VERSION,
		source: "fallback",
	});
});

void test("Claude catalog and usage requests present the resolved Claude Code version", async () => {
	const agents: string[] = [];
	const fetchFn =
		(payload: unknown): FetchFn =>
		async (_url, init) => {
			agents.push(String(new Headers(init?.headers).get("user-agent")));
			return Response.json(payload);
		};
	const version = async () => "2.1.999";
	await fetchClaudeModels(
		session,
		fetchFn({ data: [{ id: "claude-x" }] }),
		undefined,
		version,
	);
	await fetchClaudeUsage(session, fetchFn({}), undefined, version);
	assert.deepEqual(agents, [
		claudeCliUserAgent("2.1.999"),
		claudeCliUserAgent("2.1.999"),
	]);
});

void test("Claude turns present the resolved Claude Code version", async () => {
	const original = globalThis.fetch;
	const agents: string[] = [];
	globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
		agents.push(String(new Headers(init?.headers).get("user-agent")));
		return new Response(
			JSON.stringify({
				type: "error",
				error: { type: "invalid_request_error", message: "stop here" },
			}),
			{ status: 400 },
		);
	}) as typeof globalThis.fetch;
	try {
		const adapter = new ClaudeAdapter({
			models: [{ id: "claude-opus-5-5", name: "Claude Opus 5.5" }],
			streamIdleTimeoutMs: 1000,
			tokens: tokens(),
			discovery: false,
			resolveCliVersion: async () => "2.1.999",
		});
		const options: GenerateOptions = {
			provider: "claude",
			model: "claude-opus-5-5",
			messages: [
				{
					id: MessageId("m"),
					role: "user",
					content: [{ type: "text", text: "hi" }],
					source: { kind: "user" },
				},
			],
			maxTokens: 1_000,
		};
		await assert.rejects(async () => {
			for await (const _chunk of adapter.stream(options)) {
				/* drain */
			}
		});
		assert.deepEqual(agents, [claudeCliUserAgent("2.1.999")]);
	} finally {
		globalThis.fetch = original;
	}
});

void test("Settings waits out the first version lookup, but not a stalled refresh", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	localCli(t, () => OLD_LOCAL);
	const registry = t.mock.method(
		globalThis,
		"fetch",
		() => new Promise<Response>(noop),
	);
	registry.mock.mockImplementationOnce(
		() =>
			new Promise<Response>((resolve) => {
				setTimeout(() => resolve(Response.json({ version: "2.1.999" })), 1_500);
			}),
	);
	const cache = new ClaudeCliVersionCache();
	const read = presentedVersion(cache);
	const first = read();
	await t.waitFor(() => assert.equal(registry.mock.callCount(), 1));
	t.mock.timers.tick(1_000);
	await new Promise<void>((resolve) => setImmediate(resolve));
	t.mock.timers.tick(500);
	assert.deepEqual(await first, { version: "2.1.999", source: "npm" });
	cache.invalidate();
	let returned = false;
	const refresh = read().then((value) => {
		returned = true;
		return value;
	});
	t.mock.timers.tick(999);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(returned, false);
	t.mock.timers.tick(1);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(returned, true);
	assert.deepEqual(await refresh, { version: "2.1.999", source: "npm" });
	const offline = presentedVersion(new ClaudeCliVersionCache())();
	await t.waitFor(() => assert.equal(registry.mock.callCount(), 3));
	t.mock.timers.tick(5_000);
	assert.deepEqual(await offline, {
		version: CLAUDE_CLI_FALLBACK_VERSION,
		source: "fallback",
	});
});

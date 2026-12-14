import assert from "node:assert/strict";
import { test } from "node:test";
import { adapterDefaults } from "../../support/adapter.js";
import "../../support/keep-alive.js";
import type { GenerateOptions } from "@deepseek-ai/dsh-llm";
import { MessageId } from "@deepseek-ai/dsh-llm";
import type { ClaudeSession } from "../../../src/auth/session-types.js";
import { isRecord } from "../../../src/core/is-record.js";
import { ClaudeAdapter } from "../../../src/providers/claude/adapter.js";
import type { PromptCacheTtl } from "../../../src/translate/anthropic/cache.js";
import { fixtureAccounts } from "../../support/accounts.js";
import { requestBody } from "../../support/request-info.js";

const session: ClaudeSession = {
	accessToken: "at",
	refreshToken: "rt",
	expiresAt: Date.now() + 3_600_000,
	scopes: "scope",
};

type SentBody = {
	system: Record<string, unknown>[];
	messages: { content: Record<string, unknown>[] }[];
};

function parseSentBody(text: string): SentBody {
	const parsed: unknown = JSON.parse(text);
	assert.ok(
		isRecord(parsed) &&
			Array.isArray(parsed.system) &&
			Array.isArray(parsed.messages),
		"the request body carries system and messages arrays",
	);
	const system = parsed.system.filter(isRecord);
	assert.equal(
		system.length,
		parsed.system.length,
		"every system block is an object",
	);
	const messages = parsed.messages.map((entry: unknown) => {
		assert.ok(
			isRecord(entry) && Array.isArray(entry.content),
			"every message carries a content array",
		);
		const content = entry.content.filter(isRecord);
		assert.equal(
			content.length,
			entry.content.length,
			"every content block is an object",
		);
		return { content };
	});
	return { system, messages };
}

function cacheAdapter(
	promptCacheTtl: PromptCacheTtl,
	promptCacheTtlOverride: () =>
		| PromptCacheTtl
		| undefined = adapterDefaults.promptCacheTtlOverride,
) {
	return new ClaudeAdapter({
		...adapterDefaults,
		models: [{ id: "claude-opus-5-5", name: "Claude Opus 5.5" }],
		streamIdleTimeoutMs: 1000,
		tokens: fixtureAccounts("claude", { acct: session }),
		discovery: false,
		resolveCliVersion: async () => "2.1.999",
		promptCacheTtl,
		promptCacheTtlOverride,
	});
}

async function sentBody(adapter: ClaudeAdapter): Promise<SentBody> {
	const original = globalThis.fetch;
	let body = "";
	globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
		body = requestBody(init);
		return new Response(
			JSON.stringify({
				type: "error",
				error: { type: "invalid_request_error", message: "stop here" },
			}),
			{ status: 400 },
		);
	}) as typeof globalThis.fetch;
	try {
		const options: GenerateOptions = {
			provider: "claude",
			model: "claude-opus-5-5",
			system: "be brief",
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
		await assert.rejects(
			Array.fromAsync(adapter.streamAccount(options, "acct")),
			/stop here/,
		);
		return parseSentBody(body);
	} finally {
		globalThis.fetch = original;
	}
}

const markers = (body: SentBody): unknown[] =>
	[...body.system, ...body.messages.flatMap((entry) => entry.content)]
		.filter((block) => block.cache_control !== undefined)
		.map((block) => block.cache_control);

void test("a Claude turn omits ttl from five-minute cache marks", async () => {
	assert.deepEqual(markers(await sentBody(cacheAdapter("5m"))), [
		{ type: "ephemeral" },
		{ type: "ephemeral" },
	]);
});

void test("a Claude turn sends one-hour cache marks when the adapter is configured for them", async () => {
	const body = await sentBody(cacheAdapter("1h"));
	assert.deepEqual(
		markers(body),
		[
			{ type: "ephemeral", ttl: "1h" },
			{ type: "ephemeral", ttl: "1h" },
		],
		"both the tools+system mark and the conversation tail mark carry the one-hour TTL",
	);
});

void test("the Settings-page override is read per turn and beats the config value; undefined falls back", async () => {
	const oneHour = [
		{ type: "ephemeral", ttl: "1h" },
		{ type: "ephemeral", ttl: "1h" },
	];
	const fiveMinutes = [{ type: "ephemeral" }, { type: "ephemeral" }];
	assert.deepEqual(
		markers(await sentBody(cacheAdapter("5m", () => "1h"))),
		oneHour,
		"override 1h over config 5m",
	);
	assert.deepEqual(
		markers(await sentBody(cacheAdapter("1h", () => "5m"))),
		fiveMinutes,
		"override 5m over config 1h",
	);
	assert.deepEqual(
		markers(await sentBody(cacheAdapter("1h", () => undefined))),
		oneHour,
		"no override follows config",
	);
	let current: PromptCacheTtl | undefined;
	const adapter = cacheAdapter("5m", () => current);
	assert.deepEqual(markers(await sentBody(adapter)), fiveMinutes);
	current = "1h";
	assert.deepEqual(markers(await sentBody(adapter)), oneHour);
});

/**
 * The `claudePromptCacheTtl` option, end to end: adapter option → request body
 * on the wire. Body assembly is covered in models.spec.ts and translate.spec.ts;
 * this pins the wiring between them.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import "../../support/keep-alive.js";
import type { GenerateOptions } from "@deepseek-ai/dsh-llm";
import { MessageId } from "@deepseek-ai/dsh-llm";
import type { ClaudeSession } from "../../../src/auth/session-types.js";
import { isRecord } from "../../../src/core/is-record.js";
import { AccountTokenManager } from "../../../src/providers/base/accounts.js";
import { ClaudeAdapter } from "../../../src/providers/claude/adapter.js";
import type { PromptCacheTtl } from "../../../src/translate/anthropic-cache.js";
import { requestBody } from "../../support/request-info.js";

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

/** Send one turn through a real adapter and return the JSON body it POSTed. */
async function sentBody(
	promptCacheTtl: PromptCacheTtl | undefined,
	promptCacheTtlOverride?: () => PromptCacheTtl | undefined,
): Promise<SentBody> {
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
		const adapter = new ClaudeAdapter({
			models: [{ id: "claude-opus-5-5", name: "Claude Opus 5.5" }],
			streamIdleTimeoutMs: 1000,
			tokens: tokens(),
			discovery: false,
			resolveCliVersion: async () => "2.1.999",
			...(promptCacheTtl === undefined ? {} : { promptCacheTtl }),
			...(promptCacheTtlOverride === undefined
				? {}
				: { promptCacheTtlOverride }),
		});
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
		await assert.rejects(async () => {
			for await (const _chunk of adapter.stream(options)) {
				/* drain */
			}
		});
		return parseSentBody(body);
	} finally {
		globalThis.fetch = original;
	}
}

const markers = (body: Awaited<ReturnType<typeof sentBody>>): unknown[] =>
	[...body.system, ...body.messages.flatMap((entry) => entry.content)]
		.filter((block) => block.cache_control !== undefined)
		.map((block) => block.cache_control);

void test("a Claude turn sends five-minute cache marks unless the adapter is told otherwise", async () => {
	for (const ttl of [undefined, "5m"] as const) {
		const body = await sentBody(ttl);
		assert.deepEqual(
			markers(body),
			[{ type: "ephemeral" }, { type: "ephemeral" }],
			`promptCacheTtl=${String(ttl)}`,
		);
	}
});

void test("a Claude turn sends one-hour cache marks when the adapter is configured for them", async () => {
	const body = await sentBody("1h");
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
		markers(await sentBody("5m", () => "1h")),
		oneHour,
		"override 1h over config 5m",
	);
	assert.deepEqual(
		markers(await sentBody("1h", () => "5m")),
		fiveMinutes,
		"override 5m over config 1h",
	);
	assert.deepEqual(
		markers(await sentBody("1h", () => undefined)),
		oneHour,
		"no override follows config",
	);
	// The same adapter sees a later save without being rebuilt.
	let current: PromptCacheTtl | undefined;
	const override = () => current;
	assert.deepEqual(markers(await sentBody("5m", override)), fiveMinutes);
	current = "1h";
	assert.deepEqual(markers(await sentBody("5m", override)), oneHour);
});

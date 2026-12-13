import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { LlmError } from "@deepseek-ai/dsh-llm";
import type { ToolRunContext } from "@deepseek-ai/dsh-tools";
import type {
	CodexSession,
	GrokSession,
} from "../../src/auth/session-types.js";
import { codexProfileClaims } from "../../src/providers/codex/oauth.js";
import { ImageAccountPool } from "../../src/providers/pool/image.js";
import { createImageGenerateTool } from "../../src/tools/image-generate.js";
import {
	buildGrokImageGenerateBody,
	buildImageGenerateBody,
	GROK_IMAGE_EDIT_URL,
	IMAGE_EDIT_URL,
	parseImageGenerateResponse,
	sniffImageMediaType,
} from "../../src/tools/image-generate-wire.js";
import { createVideoGenerateTool } from "../../src/tools/video-generate.js";
import { createXSearchTool } from "../../src/tools/x-search.js";
import { accountHome, fixtureAccounts } from "../support/accounts.js";
import { requestBody, requestUrl } from "../support/request-info.js";

/**
 * 指定されたペイロードを含む署名なし JWT を作る
 */
function unsignedJwt(payload: Record<string, unknown>): string {
	return `h.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.s`;
}

/**
 * ツールが参照する `signal` だけを持つ実行コンテキスト
 */
function fakeExec(): ToolRunContext {
	return { signal: new AbortController().signal } as ToolRunContext;
}

function imageDependencies() {
	return {
		imagePool: new ImageAccountPool({ enabled: true, onWarn: () => undefined }),
		providerEnabled: () => true,
		resolveAttachments: () => undefined,
		resolveLlm: () => undefined,
	};
}

function imageResponse(data = Buffer.from([1, 2, 3])) {
	return Response.json({
		created: 1,
		data: [{ b64_json: data.toString("base64") }],
	});
}

function sequenceFetch(t: TestContext, responses: Response[]) {
	const requests: { url: string; body?: unknown }[] = [];
	const received = responses.map(() => Promise.withResolvers<void>());
	t.mock.method(
		globalThis,
		"fetch",
		async (url: RequestInfo | URL, init?: RequestInit) => {
			const index = requests.length;
			requests.push({
				url: requestUrl(url),
				...(init?.body === undefined
					? {}
					: { body: JSON.parse(requestBody(init)) }),
			});
			const response = responses[index];
			if (!response) {
				throw new Error("Unexpected request");
			}
			received[index]?.resolve();
			return response;
		},
	);
	return {
		requests,
		waitForRequest: async (index: number) => {
			const request = received[index];
			assert.ok(request);
			await request.promise;
			await new Promise<void>((resolve) => setImmediate(resolve));
		},
	};
}

const codexSession: CodexSession = {
	accessToken: "at",
	refreshToken: "rt",
	expiresAt: Date.now() + 3_600_000,
	accountId: "acct-1",
};
const grokSession: GrokSession = {
	accessToken: "at",
	refreshToken: "rt",
	expiresAt: Date.now() + 3_600_000,
	tokenEndpoint: "https://auth.x.ai/token",
};

void test("codexProfileClaims: top-level email and plan type", () => {
	const token = unsignedJwt({
		email: "user@example.com",
		"https://api.openai.com/auth": {
			chatgpt_plan_type: "pro",
			chatgpt_account_id: "acct-1",
		},
	});
	assert.deepEqual(codexProfileClaims(token), {
		emailAddress: "user@example.com",
		planType: "pro",
	});
});

void test("codexProfileClaims: profile-namespaced email fallback and precedence", () => {
	const namespaced = unsignedJwt({
		"https://api.openai.com/profile": { email: "profile@example.com" },
	});
	assert.deepEqual(codexProfileClaims(namespaced), {
		emailAddress: "profile@example.com",
	});
	const both = unsignedJwt({
		email: "top@example.com",
		"https://api.openai.com/profile": { email: "profile@example.com" },
	});
	assert.equal(codexProfileClaims(both).emailAddress, "top@example.com");
});

void test("codexProfileClaims: missing or malformed tokens yield no claims", () => {
	assert.deepEqual(codexProfileClaims(undefined), {});
	assert.deepEqual(codexProfileClaims("not-a-jwt"), {});
	assert.deepEqual(codexProfileClaims(unsignedJwt({ sub: "x" })), {});
});

void test("x_search rejects invalid queries and handle filters before dispatch", async (t) => {
	const { requests } = sequenceFetch(t, []);
	const tool = createXSearchTool({
		tokens: fixtureAccounts("grok", { acct: grokSession }),
	});
	await assert.rejects(
		() => tool.execute({ query: "  " }, fakeExec()),
		/non-empty/,
	);
	await assert.rejects(
		() =>
			tool.execute(
				{ query: "q", allowed_x_handles: ["a"], excluded_x_handles: ["b"] },
				fakeExec(),
			),
		/cannot be used together/,
	);
	await assert.rejects(
		() =>
			tool.execute(
				{
					query: "q",
					allowed_x_handles: Array.from({ length: 11 }, (_, i) => `h${i}`),
				},
				fakeExec(),
			),
		/at most 10/,
	);
	assert.deepEqual(requests, []);
});

void test("x_search sends normalized filters and merges inline citations without duplicates", async (t) => {
	const { requests } = sequenceFetch(t, [
		Response.json({
			output: [
				{
					type: "message",
					content: [
						{
							type: "output_text",
							text: "the answer",
							annotations: [
								{ type: "url_citation", url: "https://x.com/a/status/1" },
								{ type: "url_citation", url: "https://x.com/b/status/2" },
							],
						},
					],
				},
			],
			citations: ["https://x.com/b/status/2", "https://x.com/c/status/3"],
		}),
	]);
	const tool = createXSearchTool({
		tokens: fixtureAccounts("grok", { acct: grokSession }),
	});
	const result = await tool.execute(
		{
			query: " news ",
			allowed_x_handles: ["@OpenAI", "xai"],
			from_date: "2026-01-01",
			enable_video_understanding: true,
		},
		fakeExec(),
	);
	assert.deepEqual(requests[0]?.body, {
		model: "grok-4",
		input: [{ role: "user", content: "news" }],
		store: false,
		tools: [
			{
				type: "x_search",
				allowed_x_handles: ["OpenAI", "xai"],
				from_date: "2026-01-01",
				enable_video_understanding: true,
			},
		],
	});
	assert.deepEqual(result, {
		answer: "the answer",
		citations: [
			"https://x.com/b/status/2",
			"https://x.com/c/status/3",
			"https://x.com/a/status/1",
		],
	});
});

void test("x_search accepts ten excluded handles and omits blank filters", async (t) => {
	const { requests } = sequenceFetch(t, [Response.json({ output_text: "ok" })]);
	const tool = createXSearchTool({
		tokens: fixtureAccounts("grok", { acct: grokSession }),
	});
	const handles = Array.from({ length: 10 }, (_, i) => `h${i}`);
	await tool.execute(
		{
			query: "q",
			excluded_x_handles: [" ", ...handles.map((handle) => `@${handle}`)],
			from_date: " ",
			to_date: " 2026-01-02 ",
			enable_image_understanding: true,
		},
		fakeExec(),
	);
	assert.deepEqual(requests[0]?.body, {
		model: "grok-4",
		input: [{ role: "user", content: "q" }],
		store: false,
		tools: [
			{
				type: "x_search",
				excluded_x_handles: handles,
				to_date: "2026-01-02",
				enable_image_understanding: true,
			},
		],
	});
});

void test("x_search execute: success, error status, and logged-out", async (t) => {
	const { requests } = sequenceFetch(t, [
		Response.json({
			output_text: "hello from X",
			citations: ["https://x.com/a/1"],
		}),
		Response.json("rate limited", { status: 429 }),
	]);
	const tool = createXSearchTool({
		tokens: fixtureAccounts("grok", { acct: grokSession }),
	});
	const value = (await tool.execute({ query: "OpenAI" }, fakeExec())) as {
		answer: string;
		citations: string[];
	};
	assert.deepEqual(value, {
		answer: "hello from X",
		citations: ["https://x.com/a/1"],
	});
	const body = requests[0]?.body as {
		model: string;
		tools: { type: string }[];
		store: boolean;
	};
	assert.equal(body.model, "grok-4");
	assert.deepEqual(body.tools, [{ type: "x_search" }]);
	assert.equal(body.store, false);

	await assert.rejects(
		() => tool.execute({ query: "x" }, fakeExec()),
		(error: unknown) =>
			error instanceof LlmError && error.code === "RATE_LIMIT",
	);

	const loggedOut = createXSearchTool({
		tokens: fixtureAccounts<GrokSession>("grok", {}),
	});
	await assert.rejects(
		() => loggedOut.execute({ query: "x" }, fakeExec()),
		(error: unknown) =>
			error instanceof LlmError && error.code === "MISSING_CREDENTIAL",
	);
});

void test("x_search presentCall/presentResult shapes", async () => {
	const tool = createXSearchTool({
		tokens: fixtureAccounts("grok", { acct: grokSession }),
	});
	assert.deepEqual(tool.presentCall?.({ query: "OpenAI" }), {
		card: "generic",
		title: "x_search: OpenAI",
		kind: "search",
	});
	const view = tool.presentResult?.(
		{ query: "OpenAI" },
		{
			isError: false,
			content: [],
			meta: { answer: "a", citations: ["https://x.com/a/1"] },
		},
	);
	assert.deepEqual(view, {
		card: "web",
		kind: "search",
		sources: [{ url: "https://x.com/a/1" }],
		answer: "a",
		truncated: false,
	});
});

void test("buildImageGenerateBody: validation and pass-through", () => {
	assert.throws(() => buildImageGenerateBody({ prompt: " " }), /non-empty/);
	assert.deepEqual(
		buildImageGenerateBody({
			prompt: "a square",
			size: "1024x1024",
			quality: "low",
		}),
		{
			prompt: "a square",
			model: "gpt-image-2",
			size: "1024x1024",
			quality: "low",
		},
	);
	assert.deepEqual(buildImageGenerateBody({ prompt: "p" }), {
		prompt: "p",
		model: "gpt-image-2",
	});
});

void test("buildGrokImageGenerateBody: size→aspect_ratio and quality folding", () => {
	assert.throws(() => buildGrokImageGenerateBody({ prompt: " " }), /non-empty/);
	assert.deepEqual(
		buildGrokImageGenerateBody({
			prompt: "a square",
			size: "1024x1536",
			quality: "high",
		}),
		{
			prompt: "a square",
			model: "grok-imagine-image-2.0",
			response_format: "b64_json",
			aspect_ratio: "2:3",
			quality: "medium",
		},
	);
	assert.deepEqual(
		buildGrokImageGenerateBody({ prompt: "p", quality: "auto" }),
		{
			prompt: "p",
			model: "grok-imagine-image-2.0",
			response_format: "b64_json",
		},
	);
});

void test("sniffImageMediaType: png, jpeg, webp, and the png default", () => {
	assert.equal(
		sniffImageMediaType(
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		),
		"image/png",
	);
	assert.equal(
		sniffImageMediaType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])),
		"image/jpeg",
	);
	assert.equal(
		sniffImageMediaType(
			Buffer.concat([
				Buffer.from("RIFF"),
				Buffer.alloc(4),
				Buffer.from("WEBP"),
			]),
		),
		"image/webp",
	);
	assert.equal(sniffImageMediaType(Buffer.from([1, 2, 3])), "image/png");
});

void test("image_generate: grok fallback when codex is logged out", async (t) => {
	const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]);
	const { requests } = sequenceFetch(
		t,
		Array.from({ length: 4 }, () => imageResponse(jpeg)),
	);

	const tool = createImageGenerateTool({
		...imageDependencies(),
		codexTokens: fixtureAccounts<CodexSession>("codex", {}),
		grokTokens: fixtureAccounts("grok", { acct: grokSession }),
	});
	const value = (await tool.execute(
		{ prompt: "a cat", size: "1536x1024" },
		fakeExec(),
	)) as { paths: string[] };
	assert.equal(requests.length, 1);
	assert.equal(requests[0]?.url, "https://api.x.ai/v1/images/generations");
	assert.deepEqual(requests[0]?.body, {
		prompt: "a cat",
		model: "grok-imagine-image-2.0",
		response_format: "b64_json",
		aspect_ratio: "3:2",
	});
	const [imagePath] = value.paths;
	assert.ok(imagePath, "an image file must be written");
	assert.ok(imagePath.endsWith(".jpg"), "sniffed jpeg extension");
	assert.deepEqual(readFileSync(imagePath), jpeg);

	const codexFirst = createImageGenerateTool({
		...imageDependencies(),
		codexTokens: fixtureAccounts("codex", { acct: codexSession }),
		grokTokens: fixtureAccounts("grok", { acct: grokSession }),
	});
	await codexFirst.execute({ prompt: "a cat" }, fakeExec());
	assert.equal(
		requests[1]?.url,
		"https://chatgpt.com/backend-api/codex/images/generations",
	);

	await codexFirst.execute({ prompt: "a cat", provider: "grok" }, fakeExec());
	assert.equal(requests[2]?.url, "https://api.x.ai/v1/images/generations");

	const grokPreferred = createImageGenerateTool({
		...imageDependencies(),
		codexTokens: fixtureAccounts("codex", { acct: codexSession }),
		grokTokens: fixtureAccounts<GrokSession>("grok", {}),
	});
	await grokPreferred.execute(
		{ prompt: "a cat", provider: "grok" },
		fakeExec(),
	);
	assert.equal(
		requests[3]?.url,
		"https://chatgpt.com/backend-api/codex/images/generations",
	);

	const loggedOut = createImageGenerateTool({
		...imageDependencies(),
		codexTokens: fixtureAccounts<CodexSession>("codex", {}),
		grokTokens: fixtureAccounts<GrokSession>("grok", {}),
	});
	await assert.rejects(
		() => loggedOut.execute({ prompt: "x" }, fakeExec()),
		(error: unknown) =>
			error instanceof LlmError && error.code === "MISSING_CREDENTIAL",
	);
});

void test("parseImageGenerateResponse: b64 decode, revised prompt, empty data", () => {
	const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
	const parsed = parseImageGenerateResponse({
		data: [
			{ b64_json: png.toString("base64"), revised_prompt: "better prompt" },
		],
	});
	assert.equal(parsed.length, 1);
	assert.deepEqual(parsed[0]?.data, png);
	assert.equal(parsed[0]?.revisedPrompt, "better prompt");
	assert.throws(
		() => parseImageGenerateResponse({ data: [] }),
		/no image data/,
	);
	assert.throws(() => parseImageGenerateResponse({}), /no image data/);
});

void test("image_generate excludes disabled providers from preferred and fallback routing", async (t) => {
	const { requests } = sequenceFetch(t, [imageResponse()]);
	const tool = createImageGenerateTool({
		...imageDependencies(),
		codexTokens: fixtureAccounts("codex", { acct: codexSession }),
		grokTokens: fixtureAccounts("grok", { acct: grokSession }),
		providerEnabled: (provider) => provider === "grok",
	});
	await tool.execute({ prompt: "cat", provider: "gpt" }, fakeExec());
	assert.equal(requests[0]?.url, "https://api.x.ai/v1/images/generations");
	const disabled = createImageGenerateTool({
		...imageDependencies(),
		codexTokens: fixtureAccounts("codex", { acct: codexSession }),
		grokTokens: fixtureAccounts("grok", { acct: grokSession }),
		providerEnabled: () => false,
	});
	await assert.rejects(
		disabled.execute({ prompt: "cat" }, fakeExec()),
		/disabled/,
	);
	assert.equal(requests.length, 1);
});

void test("image_generate respects a disabled account pool on rate limits", async (t) => {
	const { requests } = sequenceFetch(t, [
		Response.json("rate limited", { status: 429 }),
		imageResponse(),
	]);
	const tool = createImageGenerateTool({
		...imageDependencies(),
		imagePool: new ImageAccountPool({
			enabled: false,
			onWarn: () => undefined,
		}),
		codexTokens: fixtureAccounts("codex", {
			first: codexSession,
			second: { ...codexSession, accountId: "acct-2", accessToken: "other" },
		}),
	});
	await assert.rejects(() => tool.execute({ prompt: "cat" }, fakeExec()), {
		code: "RATE_LIMIT",
	});
	assert.equal(requests.length, 1);
});

void test("image_generate execute: writes files, error status, and logged-out", async (t) => {
	const dir = join(accountHome(), "plugins", "subscriptions", "images");
	const png = Buffer.from([1, 2, 3]);
	const { requests } = sequenceFetch(t, [
		imageResponse(png),
		Response.json("bad request", { status: 400 }),
	]);
	const tool = createImageGenerateTool({
		...imageDependencies(),
		codexTokens: fixtureAccounts("codex", { acct: codexSession }),
	});
	const value = (await tool.execute(
		{ prompt: "a tiny red square", size: "1024x1024", quality: "low" },
		fakeExec(),
	)) as { paths: string[] };
	assert.equal(value.paths.length, 1);
	const [savedPath] = value.paths;
	assert.ok(savedPath, "an image file must be written");
	assert.equal(dirname(savedPath), dir);
	assert.deepEqual(readFileSync(savedPath), png);
	assert.equal(readdirSync(dir).length, 1);
	assert.deepEqual(requests[0]?.body, {
		prompt: "a tiny red square",
		model: "gpt-image-2",
		size: "1024x1024",
		quality: "low",
	});

	await assert.rejects(
		() => tool.execute({ prompt: "x" }, fakeExec()),
		(error: unknown) => error instanceof LlmError && error.code === "HTTP_400",
	);

	const loggedOut = createImageGenerateTool({
		...imageDependencies(),
		codexTokens: fixtureAccounts<CodexSession>("codex", {}),
	});
	await assert.rejects(
		() => loggedOut.execute({ prompt: "x" }, fakeExec()),
		(error: unknown) =>
			error instanceof LlmError && error.code === "MISSING_CREDENTIAL",
	);
});

void test("image_generate presentCall", () => {
	const tool = createImageGenerateTool({
		...imageDependencies(),
		codexTokens: fixtureAccounts("codex", { acct: codexSession }),
	});
	assert.deepEqual(tool.presentCall?.({ prompt: "a cat" }), {
		card: "generic",
		title: "image_generate: a cat",
	});
});

/**
 * `saveImage` が決まった参照を返すテスト用の添付ストア
 */
function fakeAttachments() {
	const saved: { name?: string }[] = [];
	const store = {
		saveImage: (input: {
			data: Uint8Array;
			mediaType: string;
			name?: string;
		}) => {
			saved.push(input.name === undefined ? {} : { name: input.name });
			return Promise.resolve({
				attachmentId: "att-1",
				mediaType: "image/png",
				bytes: input.data.length,
				width: 2,
				height: 3,
				...(input.name === undefined ? {} : { name: input.name }),
			});
		},
	};
	return { store, saved };
}

/**
 * 指定されたプロバイダーとモデルを使うエージェントを格納したテスト用の exec
 */
function routedExec(
	provider: string,
	model: string,
	extra: Record<string, unknown> = {},
): ToolRunContext {
	return {
		signal: new AbortController().signal,
		agent: {
			session: { requestHeader: () => ({ config: { provider, model } }) },
			options: { provider, model },
		},
		...extra,
	} as ToolRunContext;
}

/**
 * `resolveModelInfo` が指定されたモダリティを返すテスト用の llm サービス
 */
function fakeLlm(inputModalities: string[] | undefined) {
	return {
		resolveModelInfo: () =>
			Promise.resolve({
				provider: "codex",
				id: "m",
				name: "m",
				...(inputModalities === undefined ? {} : { inputModalities }),
			}),
	};
}

void test("image_generate: image-capable route commits attachments and returns image refs", async (t) => {
	const { store, saved } = fakeAttachments();
	sequenceFetch(t, [imageResponse()]);
	const tool = createImageGenerateTool({
		...imageDependencies(),
		codexTokens: fixtureAccounts("codex", { acct: codexSession }),
		resolveAttachments: () => store as never,
		resolveLlm: () => fakeLlm(["text", "image"]) as never,
	});
	const value = (await tool.execute(
		{ prompt: "a square" },
		routedExec("codex", "gpt-5.6-sol"),
	)) as {
		paths: string[];
		images?: { attachmentId: string; mediaType: string }[];
	};
	assert.equal(saved.length, 1);
	assert.equal(value.images?.length, 1);
	assert.equal(value.images?.[0]?.attachmentId, "att-1");
	assert.equal(value.images?.[0]?.mediaType, "image/png");
});

void test("image_generate: text-only route degrades to text without saving attachments", async (t) => {
	const { store, saved } = fakeAttachments();
	sequenceFetch(t, [imageResponse(), imageResponse()]);
	const tool = createImageGenerateTool({
		...imageDependencies(),
		codexTokens: fixtureAccounts("codex", { acct: codexSession }),
		resolveAttachments: () => store as never,
		resolveLlm: () => fakeLlm(["text"]) as never,
	});
	const value = (await tool.execute(
		{ prompt: "a square" },
		routedExec("codex", "gpt-text-only"),
	)) as { paths: string[]; images?: unknown[] };
	assert.equal(value.paths.length, 1, "files are still written");
	assert.equal(value.images, undefined);
	assert.equal(saved.length, 0, "no attachment commit on a text-only route");

	const noLlm = createImageGenerateTool({
		...imageDependencies(),
		codexTokens: fixtureAccounts("codex", { acct: codexSession }),
		resolveAttachments: () => store as never,
		resolveLlm: () => undefined,
	});
	const degraded = (await noLlm.execute(
		{ prompt: "a square" },
		routedExec("codex", "gpt-5.6-sol"),
	)) as { images?: unknown[] };
	assert.equal(degraded.images, undefined);
});

void test("image_generate render: image blocks when value.images present, text-only otherwise", () => {
	const tool = createImageGenerateTool({
		...imageDependencies(),
		codexTokens: fixtureAccounts("codex", { acct: codexSession }),
	});
	const withImages = tool.output.render({ prompt: "p" }, {
		paths: ["/tmp/a.png"],
		images: [
			{
				attachmentId: "att-1",
				mediaType: "image/png",
				bytes: 3,
				width: 2,
				height: 3,
				name: "a.png",
			},
		],
	} as never);
	assert.equal(withImages.length, 2);
	assert.equal(withImages[0]?.type, "text");
	assert.deepEqual(withImages[1], {
		type: "image",
		attachment: {
			attachmentId: "att-1",
			mediaType: "image/png",
			bytes: 3,
			width: 2,
			height: 3,
			name: "a.png",
		},
	});
	const textOnly = tool.output.render({ prompt: "p" }, {
		paths: ["/tmp/a.png"],
	} as never);
	assert.equal(textOnly.length, 1);
	assert.equal(textOnly[0]?.type, "text");
});

void test("video_generate rejects invalid prompts and durations before dispatch", async (t) => {
	const { requests } = sequenceFetch(t, []);
	const tool = createVideoGenerateTool({
		tokens: fixtureAccounts("grok", { acct: grokSession }),
	});
	await assert.rejects(
		() => tool.execute({ prompt: " " }, fakeExec()),
		/non-empty/,
	);
	await assert.rejects(
		() => tool.execute({ prompt: "p", duration: 2.5 }, fakeExec()),
		{ name: "ToolArgsError", message: /duration.*must be an integer/ },
	);
	for (const duration of [0, 16]) {
		await assert.rejects(
			() => tool.execute({ prompt: "p", duration }, fakeExec()),
			/between 1 and 15/,
		);
	}
	assert.deepEqual(requests, []);
});

void test("video_generate omits optional fields and rejects a missing request ID", async (t) => {
	const { requests } = sequenceFetch(t, [Response.json({})]);
	const tool = createVideoGenerateTool({
		tokens: fixtureAccounts("grok", { acct: grokSession }),
	});
	await assert.rejects(
		() => tool.execute({ prompt: "p" }, fakeExec()),
		/no request_id/,
	);
	assert.deepEqual(requests, [
		{
			url: "https://api.x.ai/v1/videos/generations",
			body: { prompt: "p", model: "grok-imagine-video-1.5" },
		},
	]);
});

for (const [response, error] of [
	[{ status: "done", video: {} }, /no video URL/],
	[{ status: "expired" }, /generation expired \(request req-1\)$/],
	[{ status: "weird" }, /unexpected status/],
	[
		{ status: "failed", error: "blocked" },
		/generation failed \(request req-1\): blocked/,
	],
] as const) {
	void test(`video_generate rejects poll response: ${response.status}`, async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const { requests, waitForRequest } = sequenceFetch(t, [
			Response.json({ request_id: "req-1" }),
			Response.json(response),
		]);
		const tool = createVideoGenerateTool({
			tokens: fixtureAccounts("grok", { acct: grokSession }),
		});
		const failure = assert.rejects(
			() => tool.execute({ prompt: "p" }, fakeExec()),
			error,
		);
		await waitForRequest(0);
		t.mock.timers.tick(3_000);
		await failure;
		assert.equal(requests.length, 2);
	});
}

void test("video_generate execute: submit, poll to done, download and save", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
	const dir = join(accountHome(), "plugins", "subscriptions", "videos");
	const mp4 = Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]);
	const { requests, waitForRequest } = sequenceFetch(t, [
		new Response(JSON.stringify({ request_id: "req-1" }), { status: 200 }),
		new Response(JSON.stringify({ status: "pending" }), { status: 200 }),
		new Response(
			JSON.stringify({
				status: "done",
				video: { url: "https://vidgen.x.ai/v.mp4", duration: 8 },
			}),
			{ status: 200 },
		),
		new Response(mp4, { status: 200 }),
	]);
	const tool = createVideoGenerateTool({
		tokens: fixtureAccounts("grok", { acct: grokSession }),
	});
	const result = tool.execute(
		{
			prompt: " a crashing wave ",
			duration: 10,
			aspect_ratio: "16:9",
			resolution: "720p",
			image_url: "https://example.com/still.png",
		},
		fakeExec(),
	);
	await waitForRequest(0);
	t.mock.timers.tick(2_999);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(requests.length, 1);
	t.mock.timers.tick(1);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(requests.length, 2);
	t.mock.timers.tick(3_000);
	const value = (await result) as {
		path: string;
		url: string;
		duration?: number;
	};
	assert.equal(dirname(value.path), dir);
	assert.ok(value.path.endsWith(".mp4"));
	assert.equal(value.url, "https://vidgen.x.ai/v.mp4");
	assert.equal(value.duration, 8);
	assert.deepEqual(readFileSync(value.path), mp4);
	assert.equal(readdirSync(dir).length, 1);

	assert.equal(requests.length, 4);
	assert.equal(requests[0]?.url, "https://api.x.ai/v1/videos/generations");
	assert.deepEqual(requests[0]?.body, {
		prompt: "a crashing wave",
		model: "grok-imagine-video-1.5",
		duration: 10,
		aspect_ratio: "16:9",
		resolution: "720p",
		image: { url: "https://example.com/still.png" },
	});
	assert.equal(requests[1]?.url, "https://api.x.ai/v1/videos/req-1");
	assert.equal(requests[2]?.url, "https://api.x.ai/v1/videos/req-1");
	assert.equal(requests[3]?.url, "https://vidgen.x.ai/v.mp4");
});

void test("video_generate execute: failed status, poll timeout, error status, logged-out", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
	const { waitForRequest } = sequenceFetch(t, [
		Response.json({ request_id: "req-2" }),
		Response.json({ status: "failed", error: { message: "moderated" } }),
		Response.json({ request_id: "req-3" }),
		Response.json({ status: "pending" }),
		Response.json("rate limited", { status: 429 }),
	]);
	const tool = createVideoGenerateTool({
		tokens: fixtureAccounts("grok", { acct: grokSession }),
	});
	const failure = assert.rejects(
		() => tool.execute({ prompt: "x" }, fakeExec()),
		/failed \(request req-2\): moderated/,
	);

	await waitForRequest(0);
	t.mock.timers.tick(3_000);
	await failure;

	const timeout = assert.rejects(
		() => tool.execute({ prompt: "x" }, fakeExec()),
		/timed out after 600000ms waiting for request req-3/,
	);
	await waitForRequest(2);
	t.mock.timers.tick(600_000);
	await timeout;

	await assert.rejects(
		() => tool.execute({ prompt: "x" }, fakeExec()),
		(error: unknown) =>
			error instanceof LlmError && error.code === "RATE_LIMIT",
	);

	const loggedOut = createVideoGenerateTool({
		tokens: fixtureAccounts<GrokSession>("grok", {}),
	});
	await assert.rejects(
		() => loggedOut.execute({ prompt: "x" }, fakeExec()),
		(error: unknown) =>
			error instanceof LlmError && error.code === "MISSING_CREDENTIAL",
	);
});

void test("video_generate presentCall and render", () => {
	const tool = createVideoGenerateTool({
		tokens: fixtureAccounts("grok", { acct: grokSession }),
	});
	assert.deepEqual(tool.presentCall?.({ prompt: "a crashing wave" }), {
		card: "generic",
		title: "video_generate: a crashing wave",
	});
	const rendered = tool.output.render({ prompt: "p" }, {
		path: "/tmp/v.mp4",
		url: "https://vidgen.x.ai/v.mp4",
		duration: 8,
	} as never);
	assert.equal(rendered.length, 1);
	assert.equal(rendered[0]?.type, "text");
	assert.match(
		(rendered[0] as { text: string }).text,
		/Saved video to \/tmp\/v\.mp4 \(8s\)/,
	);
	const meta = tool.output.presentationMeta?.({ prompt: "p" }, {
		path: "/tmp/v.mp4",
		url: "https://vidgen.x.ai/v.mp4",
		duration: 8,
	} as never);
	assert.deepEqual(meta, { fileName: "v.mp4", duration: 8 });
});

void test("image_generate: nested dispatch defers no context (code mode injects image results itself)", async (t) => {
	const { store } = fakeAttachments();
	sequenceFetch(t, [imageResponse()]);
	const tool = createImageGenerateTool({
		...imageDependencies(),
		codexTokens: fixtureAccounts("codex", { acct: codexSession }),
		resolveAttachments: () => store as never,
		resolveLlm: () => fakeLlm(["text", "image"]) as never,
	});
	const deferred: { content: { type: string }[] }[] = [];
	const exec = routedExec("codex", "gpt-5.6-sol", {
		parent: Symbol("parent"),
		deferContext: (message: { content: { type: string }[] }) =>
			deferred.push(message),
	});
	const value = (await tool.execute({ prompt: "a square" }, exec)) as {
		images?: unknown[];
	};
	assert.equal((value.images ?? []).length, 1);
	assert.equal(deferred.length, 0);
});

/**
 * 編集には保存済みのバイト列を使い、元画像の順序と所定の出力仕様を維持する
 */
function editFixture() {
	const ref = {
		attachmentId: `sha256:${"a".repeat(64)}`,
		mediaType: "image/png" as const,
		bytes: 3,
		width: 1,
		height: 1,
	};
	const reads: string[] = [];
	const store = {
		imageLimits: {
			maxImagesPerMessage: 5,
			maxImageBytes: 100,
			maxMessageImageBytes: 500,
		},
		readImage: async (input: typeof ref, signal: AbortSignal) => {
			reads.push(input.attachmentId);
			signal.throwIfAborted();
			if (input.bytes !== 3) {
				throw new Error("metadata mismatch");
			}
			return {
				ref: input,
				data: Buffer.from(input.attachmentId.includes("bbb") ? "two" : "one"),
			};
		},
		saveImage: async () => ref,
	};
	return { ref, reads, store };
}

for (const provider of ["gpt", "grok"] as const) {
	for (const count of [1, 5]) {
		void test(`image editing: ${provider}, ${count} ordered references and reusable output`, async (t) => {
			const { ref, reads, store } = editFixture();
			const references = Array.from({ length: count }, (_, i) => ({
				...ref,
				attachmentId: `sha256:${String.fromCharCode(97 + i).repeat(64)}`,
				originalDimensions: { width: 2, height: 2 },
			}));
			const wire = sequenceFetch(
				t,
				Array.from(
					{ length: 2 },
					() => new Response(JSON.stringify({ data: [{ b64_json: "b25l" }] })),
				),
			);
			const tool = createImageGenerateTool({
				...imageDependencies(),
				codexTokens: fixtureAccounts("codex", { acct: codexSession }),
				grokTokens: fixtureAccounts("grok", { acct: grokSession }),
				resolveAttachments: () => store as never,
				resolveLlm: () => fakeLlm(["text", "image"]) as never,
			});
			const value = (await tool.execute(
				{
					prompt: "change background",
					provider,
					referenceImages: references,
				},
				routedExec("codex", "m"),
			)) as { paths: string[]; images: (typeof ref)[] };
			assert.equal(
				wire.requests[0]?.url,
				provider === "gpt" ? IMAGE_EDIT_URL : GROK_IMAGE_EDIT_URL,
			);
			const body = wire.requests[0]?.body;
			assert.ok(
				typeof body === "object" && body !== null,
				"the request body is a JSON object",
			);
			const field = (name: string): unknown =>
				name in body ? Reflect.get(body, name) : undefined;
			const urls = references.map(
				(_, i) =>
					`data:image/png;base64,${Buffer.from(i === 1 ? "two" : "one").toString("base64")}`,
			);
			if (provider === "gpt") {
				assert.deepEqual(
					field("images"),
					urls.map((image_url) => ({ image_url })),
				);
			} else if (count === 1) {
				assert.deepEqual(field("image"), { type: "image_url", url: urls[0] });
			} else {
				assert.deepEqual(
					field("images"),
					urls.map((url) => ({ type: "image_url", url })),
				);
			}
			assert.equal(field("referenceImages"), undefined);
			assert.deepEqual(
				reads,
				references.map((r) => r.attachmentId),
			);
			const [editedPath] = value.paths;
			assert.ok(editedPath, "an edited image file must be written");
			assert.equal(readFileSync(editedPath, "utf8"), "one");
			const rendered = tool.output.render(
				{ prompt: "change background" },
				value as never,
			);
			assert.match((rendered[0] as { text: string }).text, /Image references/);
			await tool.execute(
				{
					prompt: "make it brighter",
					provider,
					referenceImages: value.images,
				},
				routedExec("codex", "m", { parent: Symbol("code") }),
			);
			assert.equal(wire.requests.length, 2);
		});
	}
}

void test("image editing: invalid references, missing store, limits, cancellation never generate", async (t) => {
	const { ref, reads, store } = editFixture();
	const { requests } = sequenceFetch(t, []);
	const options = {
		...imageDependencies(),
		codexTokens: fixtureAccounts("codex", { acct: codexSession }),
		resolveAttachments: () => store as never,
	};
	const tool = createImageGenerateTool(options);
	for (const references of [
		[],
		Array(6).fill(ref),
		[ref, ref],
		[{ ...ref, attachmentId: "/tmp/a.png" }],
		[{ ...ref, width: 0 }],
		[{ ...ref, bytes: 4 }],
	]) {
		await assert.rejects(() =>
			tool.execute({ prompt: "edit", referenceImages: references }, fakeExec()),
		);
	}
	await assert.rejects(
		() =>
			createImageGenerateTool({
				...options,
				resolveAttachments: () => undefined,
			}).execute({ prompt: "edit", referenceImages: [ref] }, fakeExec()),
		/attachment service/,
	);
	store.imageLimits.maxMessageImageBytes = 2;
	await assert.rejects(
		() => tool.execute({ prompt: "edit", referenceImages: [ref] }, fakeExec()),
		/limits/,
	);
	store.imageLimits.maxMessageImageBytes = ref.bytes;
	const readsBeforeAbort = reads.length;
	const exec = { ...fakeExec(), signal: AbortSignal.abort() };
	await assert.rejects(
		() => tool.execute({ prompt: "edit", referenceImages: [ref] }, exec),
		{ name: "AbortError" },
	);
	assert.equal(reads.length, readsBeforeAbort);
	assert.equal(requests.length, 0);
});

void test("image editing: provider policy fallback remains editing; upstream errors do not retry", async (t) => {
	const { ref, store } = editFixture();
	const wire = sequenceFetch(t, [new Response("bad edit", { status: 400 })]);
	const tool = createImageGenerateTool({
		...imageDependencies(),
		codexTokens: fixtureAccounts("codex", { acct: codexSession }),
		grokTokens: fixtureAccounts("grok", { acct: grokSession }),
		providerEnabled: (p) => p === "grok",
		resolveAttachments: () => store as never,
	});
	await assert.rejects(
		() =>
			tool.execute(
				{ prompt: "edit", provider: "gpt", referenceImages: [ref] },
				fakeExec(),
			),
		/400/,
	);
	assert.equal(wire.requests.length, 1);
	assert.equal(wire.requests[0]?.url, GROK_IMAGE_EDIT_URL);
});

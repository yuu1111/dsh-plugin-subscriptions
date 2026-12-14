import assert from "node:assert/strict";
import { test } from "node:test";
import type { AttachmentStore } from "@deepseek-ai/dsh-attachment";
import { AttachmentId } from "@deepseek-ai/dsh-attachment";
import type { GenerateOptions, Message } from "@deepseek-ai/dsh-llm";
import { MessageId, ToolCallId } from "@deepseek-ai/dsh-llm";
import type { ClaudeSession } from "../../../src/auth/session-types.js";
import type { CompatibleMessage } from "../../../src/core/compat.js";
import { ClaudeAdapter } from "../../../src/providers/claude/adapter.js";
import type {
	HostPathMapper,
	TranslatableMessage,
} from "../../../src/translate/resolved.js";
import {
	resolveClaudeImages,
	resolveImages,
} from "../../../src/translate/resolved.js";
import { fixtureAccounts } from "../../support/accounts.js";
import { adapterDefaults } from "../../support/adapter.js";
import { requestBody } from "../../support/request-info.js";

const MiB = 1024 * 1024;
const WIDE = {
	attachmentId: "wide",
	mediaType: "image/png",
	bytes: 9,
	width: 2560,
	height: 1215,
};
const TALL = {
	attachmentId: "tall",
	mediaType: "image/png",
	bytes: 9,
	width: 1800,
	height: 2329,
};
const SMALL = {
	attachmentId: "small",
	mediaType: "image/png",
	bytes: 9,
	width: 800,
	height: 600,
};

void test("offloaded request images remain text without reading attachments or requiring a store", async () => {
	const messages: GenerateOptions["messages"] = [
		{
			role: "user",
			content: [
				{
					type: "image",
					attachment: {
						...SMALL,
						mediaType: "image/png",
						attachmentId: AttachmentId("small"),
					},
					offloaded: true,
				},
			],
		},
	];
	const { attachments, calls } = store();
	for (const backend of [attachments, undefined]) {
		const result = await resolveImages(
			messages,
			backend,
			new AbortController().signal,
		);
		assert.equal(
			result[0]?.content.some((block) => block.type === "image"),
			false,
		);
		assert.match(
			JSON.stringify(result),
			/image omitted to fit request image limits/,
		);
	}
	assert.deepEqual(calls, []);
	assert.equal(
		messages[0]?.content[0]?.type,
		"image",
		"durable input is not rewritten",
	);
});

void test("legacy nested tool images honor offload while retained occurrences still resolve", async () => {
	const attachment = {
		...SMALL,
		mediaType: "image/png" as const,
		attachmentId: AttachmentId("small"),
	};
	const messages: CompatibleMessage[] = [
		{
			role: "user",
			content: [
				{
					type: "tool-result",
					toolCallId: ToolCallId("call"),
					content: [
						{ type: "image", attachment, offloaded: true },
						{ type: "image", attachment },
					],
				},
			],
		},
	];
	const { attachments, calls } = store();
	const result = await resolveImages(
		messages,
		attachments,
		new AbortController().signal,
	);
	assert.deepEqual(calls, ["stored:small"]);
	const block = result[0]?.content[0];
	assert.equal(block?.type, "tool-result");
	if (block?.type !== "tool-result") {
		throw new Error("missing tool result");
	}
	assert.equal(block.content.filter((part) => part.type === "image").length, 1);
	assert.match(JSON.stringify(block.content[0]), /image omitted/);
});

function withImages(...refs: object[]): Message[] {
	return [
		{
			id: MessageId("m"),
			role: "user",
			source: { kind: "user" },
			content: refs.map(
				(attachment) => ({ type: "image", attachment }) as never,
			),
		},
	];
}

/**
 * 画像ごとに使った読み取り方法を記録する添付ストア
 */
function store(
	options: { projection?: "unsupported"; hostPath?: string } = {},
) {
	const calls: string[] = [];
	const targets: unknown[] = [];
	const attachments = {
		imageHostPath: () => {
			if (options.hostPath === "throw") {
				throw new Error("invalid attachment reference");
			}
			return options.hostPath;
		},
		readImage: async (ref: { attachmentId: string }) => {
			calls.push(`stored:${ref.attachmentId}`);
			return { ref, data: new Uint8Array([111]) };
		},
		readImageRequest: async (
			ref: { attachmentId: string },
			target: unknown,
		) => {
			if (options.projection === "unsupported") {
				throw new Error(
					"The mounted attachment provider cannot derive model-request images.",
				);
			}
			calls.push(`request:${ref.attachmentId}`);
			targets.push(target);
			return {
				attachment: ref,
				data: new Uint8Array([115]),
				mediaType: "image/jpeg",
			};
		},
	};
	const { imageHostPath: _omitted, ...legacy } = attachments;
	return {
		attachments: attachments as never,
		legacy: legacy as never,
		calls,
		targets,
	};
}

const wideTarget = {
	width: 2000,
	height: 949,
	maxBytes: 1_000_000,
	maxImageBytes: 3_750_000,
	imageTargetBytes: 1_000_000,
};

async function projections(...refs: object[]) {
	const { attachments, calls, targets } = store();
	await resolveClaudeImages(
		withImages(...refs),
		attachments,
		new AbortController().signal,
		undefined,
	);
	return { calls, targets };
}

void test("image request targets fit the long edge and carry both host projection shapes", async () => {
	const exact = { ...SMALL, attachmentId: "exact", width: 2000, height: 2000 };
	const { calls, targets } = await projections(WIDE, TALL, exact, SMALL);
	assert.deepEqual(calls, [
		"request:wide",
		"request:tall",
		"stored:exact",
		"stored:small",
	]);
	assert.deepEqual(targets, [
		wideTarget,
		{ ...wideTarget, width: 1545, height: 2000 },
	]);
});

void test("a soft byte target re-encodes heavy images at their own size and caps every target", async () => {
	const heavy = { ...SMALL, attachmentId: "heavy", bytes: 1_000_001 };
	const exact = { ...SMALL, attachmentId: "exact", bytes: 1_000_000 };
	const { bytes: _bytes, ...unknownSize } = SMALL;
	const soft = await projections(heavy, exact, unknownSize, WIDE);
	assert.deepEqual(soft.calls, [
		"request:heavy",
		"stored:exact",
		"stored:small",
		"request:wide",
	]);
	const budget = {
		maxBytes: 1_000_000,
		maxImageBytes: 3_750_000,
		imageTargetBytes: 1_000_000,
	};
	assert.deepEqual(soft.targets, [
		{ width: 800, height: 600, ...budget },
		{ ...wideTarget, ...budget },
	]);
	const oversized = await projections({ ...SMALL, bytes: 4_000_000 });
	assert.deepEqual(oversized.calls, ["request:small"]);
	assert.deepEqual(oversized.targets, [{ width: 800, height: 600, ...budget }]);
});

void test("Claude re-encodes lossless screenshots over 1MB within the edge limit", async () => {
	const { attachments, calls, targets } = store();
	const heavy = { ...SMALL, attachmentId: "heavy", bytes: 3_000_000 };
	const { offloadImages } = await resolveClaudeImages(
		withImages(heavy, SMALL),
		attachments,
		new AbortController().signal,
		undefined,
	);
	assert.equal(offloadImages, 0);
	assert.deepEqual(calls, ["request:heavy", "stored:small"]);
	assert.deepEqual(targets, [
		{
			width: 800,
			height: 600,
			maxBytes: 1_000_000,
			maxImageBytes: 3_750_000,
			imageTargetBytes: 1_000_000,
		},
	]);
});

void test("offloaded images name a read-only copy when the filesystem maps the host path", async () => {
	const attachment = {
		...SMALL,
		mediaType: "image/png" as const,
		attachmentId: AttachmentId("small"),
	};
	const messages: GenerateOptions["messages"] = [
		{ role: "user", content: [{ type: "image", attachment, offloaded: true }] },
	];
	const { attachments, calls } = store({ hostPath: "host/small.png" });
	const placeholder = async (
		backend: AttachmentStore,
		mapHostPath?: HostPathMapper,
	) => {
		const result = await resolveClaudeImages(
			messages,
			backend,
			new AbortController().signal,
			mapHostPath,
		);
		assert.equal(result.offloadImages, 0);
		const block = result.messages[0]?.content[0];
		assert.equal(block?.type, "text");
		return block.text;
	};
	const mapped = await placeholder(
		attachments,
		(hostPath) => `/work/${hostPath}`,
	);
	assert.match(mapped, /read-only[^"]*"\/work\/host\/small\.png"/);
	const unavailable = /No local normalized image path/;
	assert.match(await placeholder(attachments), unavailable);
	assert.match(await placeholder(attachments, () => undefined), unavailable);
	const broken = store({ hostPath: "throw" });
	assert.match(
		await placeholder(broken.attachments, (hostPath) => hostPath),
		unavailable,
		"a failing lookup keeps the no-path text",
	);
	assert.match(
		await placeholder(attachments, () => {
			throw new Error("mapper failed");
		}),
		unavailable,
		"a failing mapper keeps the no-path text",
	);
	const legacy = store();
	assert.match(
		await placeholder(legacy.legacy, (hostPath) => hostPath),
		unavailable,
		"a store without imageHostPath keeps the no-path text",
	);
	assert.deepEqual(
		[...calls, ...broken.calls, ...legacy.calls],
		[],
		"an offloaded image is never read back",
	);
});

void test("Claude does not retry a cancelled projection with the stored image", async () => {
	const controller = new AbortController();
	const cancelled = new Error("cancelled");
	const backend = {
		async readImageRequest(
			_ref: unknown,
			_target: unknown,
			signal: AbortSignal,
		) {
			controller.abort(cancelled);
			signal.throwIfAborted();
		},
		async readImage() {
			assert.fail("cancelled projection must not fall back");
		},
	};
	await assert.rejects(
		resolveClaudeImages(
			withImages(WIDE),
			backend as never,
			controller.signal,
			undefined,
		),
		(error) => error === cancelled,
	);
});

void test("a limited route sends oversized images downscaled and leaves the rest as stored", async () => {
	const { attachments, calls, targets } = store();
	const {
		messages: [message],
		offloadImages,
	} = await resolveClaudeImages(
		withImages(WIDE, SMALL),
		attachments,
		new AbortController().signal,
		undefined,
	);
	assert.equal(offloadImages, 0);
	assert.ok(message);
	assert.deepEqual(calls, ["request:wide", "stored:small"]);
	assert.deepEqual(targets, [wideTarget]);
	assert.deepEqual(message.content[0], {
		type: "image",
		mediaType: "image/jpeg",
		dataBase64: "cw==",
	});
	assert.match(
		(message.content[1] as { text: string }).text,
		/"attachmentId":"wide","mediaType":"image\/png","bytes":9,"width":2560/,
	);
	assert.deepEqual(message.content[2], {
		type: "image",
		mediaType: "image/png",
		dataBase64: "bw==",
	});
});

void test("without a limit, or on a host that cannot project, images are sent as stored", async () => {
	const unlimited = store();
	await resolveImages(
		withImages(WIDE),
		unlimited.attachments,
		new AbortController().signal,
	);
	assert.deepEqual(unlimited.calls, ["stored:wide"]);
	const unsupported = store({ projection: "unsupported" });
	const {
		messages: [message],
		offloadImages,
	} = await resolveClaudeImages(
		withImages(WIDE),
		unsupported.attachments,
		new AbortController().signal,
		undefined,
	);
	assert.equal(offloadImages, 0);
	assert.deepEqual(unsupported.calls, ["stored:wide"]);
	assert.deepEqual(message?.content[0], {
		type: "image",
		mediaType: "image/png",
		dataBase64: "bw==",
	});
});

/**
 * ログイン済みのアカウント 1 件を使い、リクエストには `fetch` が応答する Claude アダプター
 */
function claudeAdapter(
	attachments: unknown,
	mapHostPath?: (hostPath: string) => string | undefined,
) {
	const session: ClaudeSession = {
		accessToken: "at",
		refreshToken: "rt",
		expiresAt: Date.now() + 3_600_000,
		scopes: "scope",
	};
	const tokens = fixtureAccounts("claude", { acct: session });
	return new ClaudeAdapter({
		...adapterDefaults,
		models: [{ id: "claude-opus-5-5", name: "Claude Opus 5.5" }],
		streamIdleTimeoutMs: 1000,
		tokens,
		discovery: false,
		resolveAttachments: () => attachments as never,
		resolveHostPathMapper: () => mapHostPath,
		resolveCliVersion: async () => "2.1.999",
	});
}

/**
 * `fetch` をスタブに差し替えて Claude の 1 ターンを最後まで処理し、エラーとリクエスト件数を返す
 */
async function claudeTurn(
	messages: Message[],
	attachments: unknown,
): Promise<{ error: unknown; fetches: number }> {
	let fetches = 0;
	const original = globalThis.fetch;
	globalThis.fetch = (async () => {
		fetches += 1;
		return new Response("{}", { status: 400 });
	}) as typeof globalThis.fetch;
	try {
		const options: GenerateOptions = {
			provider: "claude",
			model: "claude-opus-5-5",
			messages,
			maxTokens: 1_000,
		};
		for await (const _chunk of claudeAdapter(attachments).streamAccount(
			options,
			"acct",
		)) {
			/* drain */
		}
		return { error: undefined, fetches };
	} catch (error: unknown) {
		return { error, fetches };
	} finally {
		globalThis.fetch = original;
	}
}

/**
 * どの画像を読み出しても長さ `bytes` の生のバイト列を返す添付ストア
 */
function sizedStore(bytes: number) {
	const data = new Uint8Array(bytes);
	return {
		readImage: async (ref: unknown) => ({ ref, data }),
		readImageRequest: async (ref: unknown) => ({
			attachment: ref,
			data,
			mediaType: "image/png",
		}),
	};
}

void test("Claude turns send images within the 2000px many-image limit (#110)", async () => {
	const { attachments, calls } = store();
	const { error } = await claudeTurn(withImages(TALL), attachments);
	assert.ok(error instanceof Error);
	assert.deepEqual(calls, ["request:tall"]);
});

/**
 * 指定された base64 の長さごとにインライン画像を 1 件含む、解決済みのユーザーターン
 */
function firstResolvedContent(...lengths: number[]) {
	return lengths.map((length) => ({
		type: "image" as const,
		mediaType: "image/png",
		dataBase64: "A".repeat(length),
	}));
}

function resolvedImages(...lengths: number[]): TranslatableMessage[] {
	return [
		{
			role: "user",
			content: firstResolvedContent(...lengths),
		},
	];
}

async function offloadCount(messages: TranslatableMessage[]) {
	const result = await resolveClaudeImages(
		messages,
		undefined,
		new AbortController().signal,
		undefined,
	);
	return result.offloadImages;
}

void test("Claude offloads only above the 20 MiB base64 budget", async () => {
	assert.equal(await offloadCount(resolvedImages(8 * MiB, 12 * MiB)), 0);
	assert.equal(await offloadCount(resolvedImages(8 * MiB, 12 * MiB + 4)), 1);
});

void test("the oldest images are offloaded until the rest fit the budget", async () => {
	assert.equal(
		await offloadCount(resolvedImages(10 * MiB, 6 * MiB, 8 * MiB, 4 * MiB)),
		1,
	);
	assert.equal(
		await offloadCount(resolvedImages(2 * MiB, 2 * MiB, 18 * MiB, 4 * MiB)),
		3,
	);
});

void test("tool-result images count toward the budget and assistant images do not", async () => {
	const messages: TranslatableMessage[] = [
		{ role: "assistant", content: firstResolvedContent(24 * MiB) },
		{
			role: "user",
			content: [
				{
					type: "tool-result",
					toolCallId: ToolCallId("call"),
					content: firstResolvedContent(16 * MiB),
				},
			],
		},
		...resolvedImages(16 * MiB),
	];
	assert.equal(await offloadCount(messages), 1);
});

void test("Claude asks the host to offload the oldest images instead of sending an oversized request", async () => {
	const raw = 3_750_000;
	const refs = Array.from({ length: 7 }, (_, index) => ({
		...SMALL,
		attachmentId: `shot${index}`,
		bytes: raw,
	}));
	const { error, fetches } = await claudeTurn(
		withImages(...refs),
		sizedStore(raw),
	);
	assert.equal(fetches, 0, "nothing is sent before the host offloads");
	assert.ok(error instanceof Error);
	const failure = error as Error & {
		code?: string;
		failure?: { offloadImages?: number };
	};
	assert.equal(failure.code, "IMAGE_OFFLOAD_REQUIRED");
	const base64 = Math.ceil(raw / 3) * 4;
	assert.equal(
		failure.failure?.offloadImages,
		7 - Math.floor((20 * MiB) / base64),
	);
});

void test("Claude passes the host-path mapper to offloaded image placeholders", async () => {
	const attachment = {
		...SMALL,
		mediaType: "image/png" as const,
		attachmentId: AttachmentId("small"),
	};
	const messages: Message[] = [
		{
			id: MessageId("m"),
			role: "user",
			source: { kind: "user" },
			content: [{ type: "image", attachment, offloaded: true } as never],
		},
	];
	const { attachments } = store({ hostPath: "host/small.png" });
	let body = "";
	const original = globalThis.fetch;
	globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
		body = requestBody(init);
		return new Response("{}", { status: 400 });
	}) as typeof globalThis.fetch;
	try {
		const options: GenerateOptions = {
			provider: "claude",
			model: "claude-opus-5-5",
			messages,
			maxTokens: 1_000,
		};
		await assert.rejects(async () => {
			for await (const _chunk of claudeAdapter(
				attachments,
				(hostPath) => `/work/${hostPath}`,
			).streamAccount(options, "acct")) {
				/* drain */
			}
		});
	} finally {
		globalThis.fetch = original;
	}
	assert.match(body, /read-only[^"]*\\"\/work\/host\/small\.png\\"/);
});

void test("Claude sends a request whose images fit the budget", async () => {
	const refs = Array.from({ length: 3 }, (_, index) => ({
		...SMALL,
		attachmentId: `shot${index}`,
		bytes: 1_000_000,
	}));
	const { error, fetches } = await claudeTurn(
		withImages(...refs),
		sizedStore(1_000_000),
	);
	assert.equal(fetches, 1);
	assert.notEqual((error as { code?: string }).code, "IMAGE_OFFLOAD_REQUIRED");
});

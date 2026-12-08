/**
 * `video_generate` tool: generate videos through the grok subscription's
 * Imagine video endpoint and save them as MP4 files under the harness home.
 * The xAI API is asynchronous: POST `/v1/videos/generations` returns a
 * `request_id`, GET `/v1/videos/{request_id}` is polled until the status
 * leaves `pending`, and the completed response carries a temporary MP4 URL
 * that is downloaded promptly (the URL expires). The canonical result is the
 * saved file path; videos have no attachment surface, so the result stays
 * text-only (unlike image_generate).
 */

import { mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { dshHomePath } from "@deepseek-ai/dsh-home-paths";
import type { ToolDefinition } from "@deepseek-ai/dsh-tools";
import { defineTool } from "@deepseek-ai/dsh-tools";
import type { GrokSession } from "../auth/session-types.js";
import type { FetchFn } from "../core/async.js";
import { httpLlmError } from "../core/errors.js";
import { proxiedFetch } from "../core/http.js";
import { isRecord } from "../core/is-record.js";
import type { AccountTokenManager } from "../providers/base/accounts.js";

/**
 * Endpoint the generation request is posted to.
 */
export const VIDEO_GENERATE_URL = "https://api.x.ai/v1/videos/generations";

/**
 * The video model the grok subscription endpoint serves.
 */
export const VIDEO_GENERATE_MODEL = "grok-imagine-video-1.5";

/**
 * Polling endpoint for one generation request.
 *
 * @param requestId - 生成リクエスト ID
 * @returns ポーリング URL
 */
export function videoStatusUrl(requestId: string): string {
	return `https://api.x.ai/v1/videos/${encodeURIComponent(requestId)}`;
}

/**
 * Default delay between two status polls.
 */
export const DEFAULT_POLL_INTERVAL_MS = 3_000;

/**
 * Default overall deadline for one generation (submit → done).
 */
export const DEFAULT_MAX_WAIT_MS = 10 * 60_000;
/** xAI's supported clip length range in seconds. */
const DURATION_RANGE = { min: 1, max: 15 } as const;

/**
 * Dependencies of the `video_generate` tool.
 */
export interface VideoGenerateToolOptions {
	// Grok session source; a missing session throws the log-in hint.
	tokens: AccountTokenManager<GrokSession>;
	// Fetch implementation (injectable for tests).
	fetchFn?: FetchFn;
	// Directory override for saved videos (defaults under the harness home).
	videosDir?: string;
	// Delay between status polls (injectable for tests).
	pollIntervalMs?: number;
	// Overall deadline from submit to completion.
	maxWaitMs?: number;
}

/**
 * The wire request body for one generation call.
 */
export interface VideoGenerateRequestBody {
	prompt: string;
	model: string;
	duration?: number;
	aspect_ratio?: string;
	resolution?: string;
	image?: { url: string };
}

/**
 * Assemble the request body from tool arguments (hand-checks the non-empty
 * prompt and the duration range the schema DSL cannot express).
 *
 * @param args - ツール引数
 * @returns リクエストボディ
 */
export function buildVideoGenerateBody(args: {
	prompt: string;
	duration?: number;
	aspect_ratio?: "16:9" | "9:16" | "1:1" | "4:3" | "3:4" | "3:2" | "2:3";
	resolution?: "480p" | "720p" | "1080p";
	image_url?: string;
}): VideoGenerateRequestBody {
	const prompt = args.prompt.trim();
	if (prompt.length === 0) {
		throw new Error("video_generate: prompt must be a non-empty string");
	}
	if (
		args.duration !== undefined &&
		(!Number.isInteger(args.duration) ||
			args.duration < DURATION_RANGE.min ||
			args.duration > DURATION_RANGE.max)
	) {
		throw new Error(
			`video_generate: duration must be an integer between ${String(DURATION_RANGE.min)} and ${String(DURATION_RANGE.max)} seconds`,
		);
	}
	const imageUrl = args.image_url?.trim();
	return {
		prompt,
		model: VIDEO_GENERATE_MODEL,
		...(args.duration === undefined ? {} : { duration: args.duration }),
		...(args.aspect_ratio === undefined
			? {}
			: { aspect_ratio: args.aspect_ratio }),
		...(args.resolution === undefined ? {} : { resolution: args.resolution }),
		...(imageUrl === undefined || imageUrl.length === 0
			? {}
			: { image: { url: imageUrl } }),
	};
}

/**
 * Extract the request id from the submit response. Throws when the payload
 * carries none.
 *
 * @param payload - 送信レスポンスの本文
 * @returns リクエスト ID
 */
export function parseVideoStartResponse(payload: unknown): string {
	const body = isRecord(payload) ? payload : {};
	if (typeof body.request_id !== "string" || body.request_id.length === 0) {
		throw new Error("video_generate: the response carried no request_id");
	}
	return body.request_id;
}

/**
 * One decoded poll response.
 */
export type VideoStatus =
	| { status: "pending" }
	| { status: "done"; url: string; duration?: number }
	| { status: "failed" | "expired"; detail?: string };

/**
 * Pick the failure message out of a failed or expired poll response.
 *
 * @param body - the decoded poll response body
 * @returns the message, or undefined when the response carried none
 */
function failureDetail(body: Record<string, unknown>): string | undefined {
	const error = isRecord(body.error) ? body.error : {};
	if (typeof error.message === "string" && error.message.length > 0) {
		return error.message;
	}
	if (typeof body.error === "string" && body.error.length > 0) {
		return body.error;
	}
	return undefined;
}

/**
 * Decode one poll response. A `done` payload without a video URL and an
 * unrecognized status both throw (the poll loop cannot make progress on
 * either).
 *
 * @param payload - ポーリングレスポンスの本文
 * @returns 解釈済みの状態
 */
export function parseVideoStatusResponse(payload: unknown): VideoStatus {
	const body = isRecord(payload) ? payload : {};
	switch (body.status) {
		case "pending":
			return { status: "pending" };
		case "done": {
			const video = isRecord(body.video) ? body.video : {};
			if (typeof video.url !== "string" || video.url.length === 0) {
				throw new Error(
					"video_generate: the completed response carried no video URL",
				);
			}
			return {
				status: "done",
				url: video.url,
				...(typeof video.duration === "number"
					? { duration: video.duration }
					: {}),
			};
		}
		case "failed":
		case "expired": {
			const detail = failureDetail(body);
			return {
				status: body.status,
				...(detail === undefined ? {} : { detail }),
			};
		}
		default:
			throw new Error(
				`video_generate: unexpected status ${JSON.stringify(body.status)}`,
			);
	}
}

/**
 * Directory the downloaded MP4 files are written to.
 *
 * @returns 保存先ディレクトリのパス
 */
export function videosDirectory(): string {
	return dshHomePath("plugins", "subscriptions", "videos");
}

/** Timestamped, collision-safe file name for one generated video. */
function videoFileName(): string {
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	return `video-${stamp}-${Math.random().toString(36).slice(2, 8)}.mp4`;
}

/** Bound a call-card title's prompt. */
function truncate(text: string, max = 60): string {
	return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** Abort-aware sleep between two polls. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
	if (ms <= 0) {
		return Promise.resolve();
	}
	return new Promise((resolve, reject) => {
		const onAbort = (): void => {
			clearTimeout(timer);
			reject(
				signal.reason instanceof Error
					? signal.reason
					: new Error("video_generate: aborted"),
			);
		};
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		if (signal.aborted) {
			onAbort();
			return;
		}
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

/** The canonical output value of one successful generation. */
interface VideoGenerateValue {
	path: string;
	url: string;
	duration?: number;
}

/** Inputs of the status poll loop. */
interface PollParams {
	fetchFn: FetchFn;
	headers: Record<string, string>;
	requestId: string;
	signal: AbortSignal;
	pollIntervalMs: number;
	maxWaitMs: number;
}

/**
 * Poll the generation request until it completes.
 *
 * @param params - the poll inputs
 * @returns the completed response's video URL and duration
 */
async function pollUntilDone(
	params: PollParams,
): Promise<{ url: string; duration?: number }> {
	const { fetchFn, headers, requestId, signal, pollIntervalMs, maxWaitMs } =
		params;
	const deadline = Date.now() + maxWaitMs;
	for (;;) {
		await sleep(pollIntervalMs, signal);
		const poll = await fetchFn(videoStatusUrl(requestId), {
			method: "GET",
			headers,
			signal,
		});
		if (!poll.ok) {
			throw await httpLlmError(poll, "video_generate");
		}
		const status = parseVideoStatusResponse(await poll.json());
		if (status.status === "done") {
			return status;
		}
		if (status.status === "failed" || status.status === "expired") {
			throw new Error(
				`video_generate: generation ${status.status} (request ${requestId})` +
					(status.detail === undefined ? "" : `: ${status.detail}`),
			);
		}
		if (Date.now() >= deadline) {
			throw new Error(
				`video_generate: timed out after ${String(maxWaitMs)}ms waiting for request ${requestId}`,
			);
		}
	}
}

/**
 * Download the finished MP4 and save it under a fresh file name.
 *
 * @param fetchFn - fetch implementation
 * @param url - temporary signed MP4 URL
 * @param signal - abort signal of the tool call
 * @param directory - directory to save into
 * @returns the saved file path
 */
async function downloadVideo(
	fetchFn: FetchFn,
	url: string,
	signal: AbortSignal,
	directory: string,
): Promise<string> {
	// The MP4 lives on a separate signed host: no auth header on purpose.
	const download = await fetchFn(url, { method: "GET", signal });
	if (!download.ok) {
		throw await httpLlmError(download, "video_generate download");
	}
	const data = Buffer.from(await download.arrayBuffer());
	await mkdir(directory, { recursive: true });
	const path = join(directory, videoFileName());
	await writeFile(path, data);
	return path;
}

/**
 * Build the `video_generate` tool definition.
 *
 * @param options - grok session source, fetch implementation, and video directory.
 * @returns the tool to register on `ctx.tools`.
 */
export function createVideoGenerateTool(
	options: VideoGenerateToolOptions,
): ToolDefinition {
	const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
	const maxWaitMs = options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
	return defineTool({
		name: "video_generate",
		description:
			`Generate a short video (1-15 seconds) with the grok subscription (${VIDEO_GENERATE_MODEL}) ` +
			"and save it as an MP4 file. Generation is asynchronous and may take a minute or more; " +
			"the tool waits for completion and returns the saved file path. " +
			"Optionally animate a still image by passing image_url (image-to-video).",
		parameters: {
			prompt: {
				type: "string",
				required: true,
				description: "What the video should show.",
			},
			duration: {
				type: "integer",
				description:
					"Clip length in seconds (1-15); omit for the provider default.",
			},
			aspect_ratio: {
				type: "string",
				enum: ["16:9", "9:16", "1:1", "4:3", "3:4", "3:2", "2:3"],
				description:
					"Output aspect ratio; omit for the provider default (16:9).",
			},
			resolution: {
				type: "string",
				enum: ["480p", "720p", "1080p"],
				description:
					"Output resolution; omit for the provider default (480p). Higher is slower.",
			},
			image_url: {
				type: "string",
				description:
					"Optional public URL or base64 data URL of a JPEG/PNG/WebP image to animate " +
					"(image-to-video); the image becomes the starting frame.",
			},
		},
		output: {
			schema: {
				type: "object",
				properties: {
					path: { type: "string", required: true },
					url: { type: "string", required: true },
					duration: { type: "number" },
				},
				additionalProperties: false,
			},
			render: (_args, value) => [
				{
					type: "text",
					text:
						`Saved video to ${value.path}` +
						(value.duration === undefined
							? ""
							: ` (${String(value.duration)}s)`) +
						`\nTemporary provider URL (expires soon): ${value.url}`,
				},
			],
			// The client toolview fetches the bytes by bare file name through the
			// `/subscriptions-auth` `video` endpoint; meta hands it that name.
			presentationMeta: (_args, value) => ({
				fileName: basename(value.path),
				...(value.duration === undefined ? {} : { duration: value.duration }),
			}),
		},
		presentCall: (args) => ({
			card: "generic",
			title: `video_generate: ${truncate(args.prompt)}`,
		}),
		async execute(args, exec) {
			const body = buildVideoGenerateBody(args);
			const session = await options.tokens.session();
			const fetchFn = options.fetchFn ?? proxiedFetch;
			const headers = {
				authorization: `Bearer ${session.accessToken}`,
				accept: "application/json",
			};
			const submit = await fetchFn(VIDEO_GENERATE_URL, {
				method: "POST",
				headers: { ...headers, "content-type": "application/json" },
				body: JSON.stringify(body),
				signal: exec.signal,
			});
			if (!submit.ok) {
				throw await httpLlmError(submit, "video_generate");
			}
			const requestId = parseVideoStartResponse(await submit.json());
			const done = await pollUntilDone({
				fetchFn,
				headers,
				requestId,
				signal: exec.signal,
				pollIntervalMs,
				maxWaitMs,
			});
			const path = await downloadVideo(
				fetchFn,
				done.url,
				exec.signal,
				options.videosDir ?? videosDirectory(),
			);

			const value: VideoGenerateValue = {
				path,
				url: done.url,
				...(done.duration === undefined ? {} : { duration: done.duration }),
			};
			return value;
		},
	});
}

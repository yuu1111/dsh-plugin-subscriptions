import { mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type {
	AttachmentStore,
	ImageAttachmentRef,
} from "@deepseek-ai/dsh-attachment";
import { AttachmentId } from "@deepseek-ai/dsh-attachment";
import { dshHomePath } from "@deepseek-ai/dsh-home-paths";
import type { ContentBlock, LlmRuntime } from "@deepseek-ai/dsh-llm";
import type { ToolDefinition, ToolExecution } from "@deepseek-ai/dsh-tools";
import { defineTool } from "@deepseek-ai/dsh-tools";
import type { CodexSession, GrokSession } from "../auth/store.js";
import type { FetchFn } from "../core/async.js";
import { proxiedFetch } from "../core/http.js";
import type { AccountTokenManager } from "../providers/base/accounts.js";
import { codexRateLimitReset } from "../providers/codex/adapter.js";
import { grokRateLimitReset } from "../providers/grok/adapter.js";
import { ImageAccountPool } from "../providers/pool/image.js";

/**
 * Endpoint the codex generation request is posted to.
 */
export const IMAGE_GENERATE_URL =
	"https://chatgpt.com/backend-api/codex/images/generations";

/**
 * Codex 画像編集エンドポイント
 */
export const IMAGE_EDIT_URL =
	"https://chatgpt.com/backend-api/codex/images/edits";

/**
 * The image model the codex subscription endpoint serves.
 */
export const IMAGE_GENERATE_MODEL = "gpt-image-2";

/**
 * Endpoint the grok generation request is posted to.
 */
export const GROK_IMAGE_GENERATE_URL = "https://api.x.ai/v1/images/generations";

/**
 * Grok 画像編集エンドポイント
 */
export const GROK_IMAGE_EDIT_URL = "https://api.x.ai/v1/images/edits";

/**
 * The image model the grok subscription endpoint serves.
 */
export const GROK_IMAGE_GENERATE_MODEL = "grok-imagine-image-2.0";

/**
 * Dependencies of the `image_generate` tool.
 */
export interface ImageGenerateToolOptions {
	imagePool?: ImageAccountPool;
	providerEnabled?: (
		provider: "codex" | "grok",
		createdAt: number | undefined,
	) => boolean;
	codexTokens?: AccountTokenManager<CodexSession>;
	grokTokens?: AccountTokenManager<GrokSession>;
	fetchFn?: FetchFn;
	imagesDir?: string;
	resolveAttachments?: () => AttachmentStore | undefined;
	resolveLlm?: () => LlmRuntime | undefined;
}

/**
 * The wire request body for one generation call.
 */
export interface ImageGenerateRequestBody {
	prompt: string;
	model: string;
	size?: string;
	quality?: string;
}

/**
 * The tool's own argument shape, shared by both provider body builders.
 */
export interface ImageGenerateArgs {
	prompt: string;
	size?: "1024x1024" | "1024x1536" | "1536x1024" | "auto";
	quality?: "low" | "medium" | "high" | "auto";
	provider?: "gpt" | "grok";
	referenceImages?: ImageGenerateImageValue[];
}

/** Resolve references before any upstream request; never silently generate on invalid edits. */
async function resolveReferenceImages(
	refs: ImageGenerateImageValue[] | undefined,
	attachments: AttachmentStore | undefined,
	signal: AbortSignal,
): Promise<string[] | undefined> {
	if (refs === undefined) {
		return undefined;
	}
	if (!Array.isArray(refs) || refs.length < 1 || refs.length > 5) {
		throw new Error(
			"image_generate: referenceImages must contain 1–5 complete image references; omit only for a new image",
		);
	}
	if (attachments === undefined) {
		throw new Error(
			"image_generate: editing requires the DSH attachment service",
		);
	}
	const seen = new Set<string>();
	let totalBytes = 0;
	const urls: string[] = [];
	for (const ref of refs) {
		signal.throwIfAborted();
		if (
			ref === null ||
			typeof ref !== "object" ||
			typeof ref.attachmentId !== "string" ||
			!/^sha256:[a-f0-9]{64}$/.test(ref.attachmentId) ||
			!["image/png", "image/jpeg", "image/webp", "image/gif"].includes(
				ref.mediaType,
			) ||
			![ref.bytes, ref.width, ref.height].every(
				(value) => Number.isSafeInteger(value) && value > 0,
			)
		) {
			throw new Error(
				"image_generate: invalid referenceImages entry; copy a complete image reference or call read_image for a local file. Do not omit references to retry an edit.",
			);
		}
		if (seen.has(ref.attachmentId)) {
			throw new Error(
				"image_generate: referenceImages contains duplicate images",
			);
		}
		seen.add(ref.attachmentId);
		if (
			refs.length > attachments.imageLimits.maxImagesPerMessage ||
			ref.bytes > attachments.imageLimits.maxImageBytes ||
			totalBytes + ref.bytes > attachments.imageLimits.maxMessageImageBytes
		) {
			throw new Error(
				"image_generate: referenceImages exceed DSH image limits",
			);
		}
		const stored = await attachments.readImage(imageRefFromValue(ref), signal);
		totalBytes += stored.data.byteLength;
		if (totalBytes > attachments.imageLimits.maxMessageImageBytes) {
			throw new Error(
				"image_generate: referenceImages exceed DSH image limits",
			);
		}
		urls.push(
			`data:${stored.ref.mediaType};base64,${Buffer.from(stored.data).toString("base64")}`,
		);
	}
	return urls;
}

/**
 * Assemble the codex request body from tool arguments (hand-checks the
 * non-empty prompt the schema DSL cannot express).
 *
 * @param args - ツール引数
 * @returns 画像生成のリクエスト本文
 */
export function buildImageGenerateBody(
	args: ImageGenerateArgs,
): ImageGenerateRequestBody {
	const prompt = args.prompt.trim();
	if (prompt.length === 0) {
		throw new Error("image_generate: prompt must be a non-empty string");
	}
	return {
		prompt,
		model: IMAGE_GENERATE_MODEL,
		...(args.size === undefined ? {} : { size: args.size }),
		...(args.quality === undefined ? {} : { quality: args.quality }),
	};
}

/** The codex `size` values mapped onto grok aspect ratios. */
const GROK_ASPECT_RATIOS: Record<
	NonNullable<ImageGenerateArgs["size"]>,
	string
> = {
	"1024x1024": "1:1",
	"1024x1536": "2:3",
	"1536x1024": "3:2",
	auto: "auto",
};

/**
 * The wire request body for one grok generation call.
 */
export interface GrokImageGenerateRequestBody {
	prompt: string;
	model: string;
	response_format: "b64_json";
	aspect_ratio?: string;
	quality?: "low" | "medium";
}

/**
 * ツールの quality を Grok の low / medium へ畳み込む
 *
 * @param quality - ツール引数の quality
 * @returns Grok の quality、プロバイダー既定に任せる場合は undefined
 */
function grokQuality(
	quality: ImageGenerateArgs["quality"],
): "low" | "medium" | undefined {
	if (quality === "low") {
		return "low";
	}
	if (quality === "medium" || quality === "high") {
		return "medium";
	}
	return undefined;
}

/**
 * Assemble the grok request body from the same tool arguments: `size` maps
 * onto the nearest `aspect_ratio`, and `quality` folds into grok's low/medium
 * pair (`high` → `medium`, `auto` → provider default).
 *
 * @param args - ツール引数
 * @returns Grok 画像生成のリクエスト本文
 */
export function buildGrokImageGenerateBody(
	args: ImageGenerateArgs,
): GrokImageGenerateRequestBody {
	const prompt = args.prompt.trim();
	if (prompt.length === 0) {
		throw new Error("image_generate: prompt must be a non-empty string");
	}
	const quality = grokQuality(args.quality);
	return {
		prompt,
		model: GROK_IMAGE_GENERATE_MODEL,
		response_format: "b64_json",
		...(args.size === undefined
			? {}
			: { aspect_ratio: GROK_ASPECT_RATIOS[args.size] }),
		...(quality === undefined ? {} : { quality }),
	};
}

/**
 * One generated image decoded from the response.
 */
export interface GeneratedImage {
	// PNG bytes.
	data: Buffer;
	// Provider-revised prompt, when the response carries one.
	revisedPrompt?: string;
}

/**
 * Parse the generations response into decodable images. Throws when the
 * payload carries no usable `b64_json` entries.
 *
 * @param payload - レスポンス JSON
 * @returns 取り出した生成画像の配列
 */
export function parseImageGenerateResponse(payload: unknown): GeneratedImage[] {
	const entries: unknown[] =
		typeof payload === "object" &&
		payload !== null &&
		"data" in payload &&
		Array.isArray(payload.data)
			? payload.data
			: [];
	const images: GeneratedImage[] = [];
	for (const entry of entries) {
		if (typeof entry !== "object" || entry === null || !("b64_json" in entry)) {
			continue;
		}
		const b64 = entry.b64_json;
		if (typeof b64 !== "string" || b64.length === 0) {
			continue;
		}
		const revised =
			"revised_prompt" in entry ? entry.revised_prompt : undefined;
		images.push({
			data: Buffer.from(b64, "base64"),
			...(typeof revised === "string" && revised.length > 0
				? { revisedPrompt: revised }
				: {}),
		});
	}
	if (images.length === 0) {
		throw new Error("image_generate: the response carried no image data");
	}
	return images;
}

/**
 * Directory the generated image files are written to.
 *
 * @returns 生成画像の保存先ディレクトリ
 */
export function imagesDirectory(): string {
	return dshHomePath("plugins", "subscriptions", "images");
}

/**
 * Media types the attachment store accepts and this tool can produce.
 */
export type GeneratedImageMediaType = "image/png" | "image/jpeg" | "image/webp";

/**
 * Sniff a generated image's media type from its magic bytes (codex serves
 * PNG; grok's format is undocumented, so trust the bytes). Unrecognized data
 * defaults to PNG, matching the historical behavior.
 *
 * @param data - 画像のバイト列
 * @returns 先頭バイトから判定したメディアタイプ
 */
export function sniffImageMediaType(data: Buffer): GeneratedImageMediaType {
	if (
		data.length >= 3 &&
		data[0] === 0xff &&
		data[1] === 0xd8 &&
		data[2] === 0xff
	) {
		return "image/jpeg";
	}
	if (
		data.length >= 12 &&
		data.toString("latin1", 0, 4) === "RIFF" &&
		data.toString("latin1", 8, 12) === "WEBP"
	) {
		return "image/webp";
	}
	return "image/png";
}

/** File extension for one sniffed media type. */
const MEDIA_TYPE_EXTENSIONS: Record<GeneratedImageMediaType, string> = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/webp": "webp",
};

/** Timestamped, collision-safe file name for one generated image. */
function imageFileName(
	index: number,
	mediaType: GeneratedImageMediaType,
): string {
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	return `image-${stamp}-${Math.random().toString(36).slice(2, 8)}-${index}.${MEDIA_TYPE_EXTENSIONS[mediaType]}`;
}

/** Bound a call-card title's prompt. */
function truncate(text: string, max = 60): string {
	return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/**
 * Non-throwing image-capability check for the calling route (read_image's
 * gate, softened: a generated image that cannot enter history degrades to the
 * text-only result instead of failing the call). Resolves the session's
 * latest routed provider/model and answers whether the exact route declares
 * image input; any resolution failure means "no".
 */
async function routeDeclaresImageInput(
	resolveLlm: (() => LlmRuntime | undefined) | undefined,
	exec: ToolExecution,
): Promise<boolean> {
	const llm = resolveLlm?.();
	const routed = exec.agent?.session.requestHeader()?.config;
	const provider = routed?.provider ?? exec.agent?.options.provider;
	const model = routed?.model ?? exec.agent?.options.model;
	if (llm === undefined || provider === undefined || model === undefined) {
		return false;
	}
	try {
		const active = await llm.resolveModelInfo(provider, model, exec.signal);
		return active.inputModalities?.includes("image") === true;
	} catch {
		return false;
	}
}

/** Canonical image metadata as the output schema declares it. */
interface ImageGenerateImageValue {
	attachmentId: string;
	mediaType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
	bytes: number;
	width: number;
	height: number;
	name?: string;
	originalDimensions?: { width: number; height: number };
}

/** The canonical output value of one successful generation. */
interface ImageGenerateValue {
	paths: string[];
	images?: ImageGenerateImageValue[];
	revisedPrompt?: string;
}

/** Re-brand one canonical image entry into the attachment reference an ImageBlock carries. */
function imageRefFromValue(image: ImageGenerateImageValue): ImageAttachmentRef {
	return {
		attachmentId: AttachmentId(image.attachmentId),
		mediaType: image.mediaType,
		bytes: image.bytes,
		width: image.width,
		height: image.height,
		...(image.name === undefined ? {} : { name: image.name }),
		...(image.originalDimensions === undefined
			? {}
			: { originalDimensions: image.originalDimensions }),
	};
}

/** Project the canonical value into the model-facing text + image blocks. */
function imageGenerateContent(value: ImageGenerateValue): ContentBlock[] {
	return [
		imageGenerateText(value),
		...(value.images ?? []).map((image) => ({
			type: "image" as const,
			attachment: imageRefFromValue(image),
		})),
	];
}

/** The text summary of one generation, shared by the model content and the UI card. */
function imageGenerateText(value: ImageGenerateValue): ContentBlock {
	const text =
		`Saved ${value.paths.length} image(s):\n${value.paths.map((path) => `- ${path}`).join("\n")}` +
		(value.images?.length
			? `\n\nImage references (for image_generate.referenceImages): ${JSON.stringify(value.images)}`
			: "") +
		(value.revisedPrompt === undefined
			? ""
			: `\n\nRevised prompt: ${value.revisedPrompt}`);
	return { type: "text", text };
}

/**
 * 画像リクエストが使うプロバイダーの選択結果
 */
interface ImageProviderSelection {
	preferGrok: boolean;
	codexEnabled: boolean;
	grokEnabled: boolean;
	useCodex: boolean;
	useGrok: boolean;
}

/**
 * 画像リクエスト 1 回分の入力
 */
interface ImageRequestContext {
	args: ImageGenerateArgs;
	references: string[] | undefined;
	options: ImageGenerateToolOptions;
	imagePool: ImageAccountPool;
	exec: ToolExecution;
	fetchFn: FetchFn;
}

/**
 * Pick the provider: the preferred one (default gpt) when logged in, the
 * other as the fallback. A configured-but-logged-out manager still resolves
 * through `session()` later so the standard log-in hint surfaces.
 *
 * @param args - ツール引数
 * @param options - ツールの依存
 * @param createdAt - セッションの作成時刻
 * @returns プロバイダーの選択結果
 */
async function selectImageProvider(
	args: ImageGenerateArgs,
	options: ImageGenerateToolOptions,
	createdAt: number | undefined,
): Promise<ImageProviderSelection> {
	const preferGrok = args.provider === "grok";
	const codexEnabled = options.providerEnabled?.("codex", createdAt) !== false;
	const grokEnabled = options.providerEnabled?.("grok", createdAt) !== false;
	const codexReady =
		codexEnabled &&
		options.codexTokens !== undefined &&
		(await options.codexTokens.list()).length > 0;
	const grokReady =
		grokEnabled &&
		options.grokTokens !== undefined &&
		(await options.grokTokens.list()).length > 0;
	const useGrok = preferGrok ? grokReady : grokReady && !codexReady;
	const useCodex = !useGrok && codexReady;
	return { preferGrok, codexEnabled, grokEnabled, useCodex, useGrok };
}

/**
 * 選択したプロバイダーへ画像リクエストを送る
 *
 * @param selection - プロバイダーの選択結果
 * @param context - 画像リクエストの入力
 * @returns プロバイダーの応答
 */
async function requestImage(
	selection: ImageProviderSelection,
	context: ImageRequestContext,
): Promise<Response> {
	const { options } = context;
	if (selection.useCodex && options.codexTokens !== undefined) {
		return await requestCodexImage(options.codexTokens, context);
	}
	if (selection.useGrok && options.grokTokens !== undefined) {
		return await requestGrokImage(options.grokTokens, context);
	}
	return await failWithoutProvider(selection, options);
}

/**
 * Codex の画像生成または編集を送る
 *
 * @param tokens - Codex のアカウント管理
 * @param context - 画像リクエストの入力
 * @returns Codex の応答
 */
function requestCodexImage(
	tokens: AccountTokenManager<CodexSession>,
	context: ImageRequestContext,
): Promise<Response> {
	const { args, references, imagePool, exec, fetchFn } = context;
	return imagePool.request({
		provider: "codex",
		tokens,
		signal: exec.signal,
		owner: exec.agent?.session,
		rateLimitReset: codexRateLimitReset,
		send: (session) =>
			fetchFn(references === undefined ? IMAGE_GENERATE_URL : IMAGE_EDIT_URL, {
				method: "POST",
				headers: {
					authorization: `Bearer ${session.accessToken}`,
					"chatgpt-account-id": session.accountId,
					originator: "codex_cli_rs",
					"content-type": "application/json",
					accept: "application/json",
				},
				body: JSON.stringify({
					...buildImageGenerateBody(args),
					...(references === undefined
						? {}
						: {
								images: references.map((image_url) => ({ image_url })),
							}),
				}),
				signal: exec.signal,
			}),
	});
}

/**
 * Grok の画像編集に渡す参照画像のフィールドを作る
 *
 * @param references - 参照画像の data URL 列、新規生成なら undefined
 * @returns リクエスト本文へ展開するフィールド
 */
function grokReferenceFields(
	references: string[] | undefined,
): Record<string, unknown> {
	if (references === undefined) {
		return {};
	}
	if (references.length === 1) {
		return { image: { type: "image_url", url: references[0] } };
	}
	return {
		images: references.map((url) => ({
			type: "image_url",
			url,
		})),
	};
}

/**
 * Grok の画像生成または編集を送る
 *
 * @param tokens - Grok のアカウント管理
 * @param context - 画像リクエストの入力
 * @returns Grok の応答
 */
function requestGrokImage(
	tokens: AccountTokenManager<GrokSession>,
	context: ImageRequestContext,
): Promise<Response> {
	const { args, references, imagePool, exec, fetchFn } = context;
	return imagePool.request({
		provider: "grok",
		tokens,
		signal: exec.signal,
		owner: exec.agent?.session,
		rateLimitReset: grokRateLimitReset,
		send: (session) =>
			fetchFn(
				references === undefined
					? GROK_IMAGE_GENERATE_URL
					: GROK_IMAGE_EDIT_URL,
				{
					method: "POST",
					headers: {
						authorization: `Bearer ${session.accessToken}`,
						"content-type": "application/json",
						accept: "application/json",
					},
					body: JSON.stringify({
						...buildGrokImageGenerateBody(args),
						...grokReferenceFields(references),
					}),
					signal: exec.signal,
				},
			),
	});
}

/**
 * 利用できるプロバイダーがないときの失敗を投げる ログアウト中ならログイン案内が先に出る
 *
 * @param selection - プロバイダーの選択結果
 * @param options - ツールの依存
 * @returns 常に例外を投げる
 */
async function failWithoutProvider(
	selection: ImageProviderSelection,
	options: ImageGenerateToolOptions,
): Promise<never> {
	if (!selection.codexEnabled && !selection.grokEnabled) {
		throw new Error("image_generate: disabled for this session");
	}
	const codex = selection.codexEnabled ? options.codexTokens : undefined;
	const grok = selection.grokEnabled ? options.grokTokens : undefined;
	const manager = selection.preferGrok ? (grok ?? codex) : (codex ?? grok);
	if (manager === undefined) {
		throw new Error("image_generate: no image provider is configured");
	}
	await manager.session(); // logged out: throws the provider's log-in hint
	throw new Error("image_generate: no image provider is logged in");
}

/**
 * 生成画像をファイルへ書き出す
 *
 * @param images - 生成画像
 * @param directory - 保存先ディレクトリ
 * @returns 保存したファイルのパスとメディアタイプ
 */
async function saveGeneratedImages(
	images: readonly GeneratedImage[],
	directory: string,
): Promise<{ path: string; mediaType: GeneratedImageMediaType }[]> {
	await mkdir(directory, { recursive: true });
	const saved: { path: string; mediaType: GeneratedImageMediaType }[] = [];
	for (const [index, image] of images.entries()) {
		const mediaType = sniffImageMediaType(image.data);
		const path = join(directory, imageFileName(index, mediaType));
		await writeFile(path, image.data);
		saved.push({ path, mediaType });
	}
	return saved;
}

/**
 * 生成画像を添付参照として保存する 呼び出し経路が画像入力に対応しない場合は空を返す
 *
 * @param images - 生成画像
 * @param saved - 保存済みファイル
 * @param options - ツールの依存
 * @param exec - ツール実行コンテキスト
 * @returns 出力スキーマ形式の画像参照
 */
async function attachGeneratedImages(
	images: readonly GeneratedImage[],
	saved: readonly { path: string; mediaType: GeneratedImageMediaType }[],
	options: ImageGenerateToolOptions,
	exec: ToolExecution,
): Promise<ImageGenerateImageValue[]> {
	// Inline display requires durable attachment references, and those may
	// only enter session history on a route that declares image input.
	// Either condition failing degrades to the text-only result.
	const attachments = options.resolveAttachments?.();
	const imageCapable =
		attachments !== undefined &&
		(await routeDeclaresImageInput(options.resolveLlm, exec));
	const refs: ImageGenerateImageValue[] = [];
	if (attachments === undefined || !imageCapable) {
		return refs;
	}
	for (const [index, image] of images.entries()) {
		const file = saved[index];
		if (file === undefined) {
			continue;
		}
		const ref = await attachments.saveImage({
			data: image.data,
			mediaType: file.mediaType,
			name: basename(file.path),
		});
		refs.push({
			attachmentId: ref.attachmentId,
			mediaType: ref.mediaType,
			bytes: ref.bytes,
			width: ref.width,
			height: ref.height,
			...(ref.name === undefined ? {} : { name: ref.name }),
		});
	}
	return refs;
}

/**
 * Build the `image_generate` tool definition.
 *
 * @param options - codex session source, fetch implementation, and image directory.
 * @returns the tool to register on `ctx.tools`.
 */
export function createImageGenerateTool(
	options: ImageGenerateToolOptions,
): ToolDefinition {
	const imagePool = options.imagePool ?? new ImageAccountPool();
	return defineTool({
		name: "image_generate",
		description:
			"Generate an image with the ChatGPT subscription (gpt-image-2) or the Grok " +
			"subscription (grok-imagine-image-2.0) and save it as an image file. The `provider` " +
			"parameter picks the preferred provider (default gpt); when the preferred one is logged " +
			"out the other serves as fallback. " +
			"Within the selected provider, image requests use available subscription accounts; " +
			"quota or authentication rejection can switch accounts without changing providers. " +
			"Returns the saved file paths; on image-capable models the image itself is attached. " +
			"To edit or use existing images as references, pass referenceImages copied from the image reference text " +
			"or structured tool results (read_image.image or image_generate.images). Select only the images the user " +
			"intends, in prompt order. For local files, call read_image first. Omit referenceImages only for a new image. " +
			"If an edit reference fails, fix it and retry; never omit it to substitute text-to-image generation.",
		parameters: {
			referenceImages: {
				type: "array",
				description:
					"Optional 1–5 ordered complete DSH image references to edit or use as source images. Not file paths or URLs. Omit only for new images.",
				items: {
					type: "object",
					additionalProperties: false,
					properties: {
						attachmentId: { type: "string", required: true },
						mediaType: {
							type: "string",
							enum: ["image/png", "image/jpeg", "image/webp", "image/gif"],
							required: true,
						},
						bytes: { type: "integer", required: true },
						width: { type: "integer", required: true },
						height: { type: "integer", required: true },
						name: { type: "string" },
						originalDimensions: {
							type: "object",
							additionalProperties: false,
							properties: {
								width: { type: "integer", required: true },
								height: { type: "integer", required: true },
							},
						},
					},
				},
			},
			prompt: {
				type: "string",
				required: true,
				description: "What the image should show.",
			},
			size: {
				type: "string",
				enum: ["1024x1024", "1024x1536", "1536x1024", "auto"],
				description: "Image dimensions; omit for the provider default.",
			},
			quality: {
				type: "string",
				enum: ["low", "medium", "high", "auto"],
				description: "Rendering quality; omit for the provider default.",
			},
			provider: {
				type: "string",
				enum: ["gpt", "grok"],
				description:
					"Preferred provider (default gpt); the other one serves as fallback when the preferred is logged out.",
			},
		},
		output: {
			schema: {
				type: "object",
				properties: {
					paths: { type: "array", items: { type: "string" }, required: true },
					images: {
						type: "array",
						items: {
							type: "object",
							additionalProperties: false,
							properties: {
								attachmentId: { type: "string", required: true },
								mediaType: {
									type: "string",
									enum: ["image/png", "image/jpeg", "image/webp", "image/gif"],
									required: true,
								},
								bytes: { type: "integer", required: true },
								width: { type: "integer", required: true },
								height: { type: "integer", required: true },
								name: { type: "string" },
							},
						},
					},
					revisedPrompt: { type: "string" },
				},
				additionalProperties: false,
			},
			render: (_args, value) => imageGenerateContent(value),
		},
		presentCall: (args) => ({
			card: "generic",
			title: `image_generate${args.referenceImages === undefined ? "" : ` (edit, ${args.referenceImages.length} images)`}: ${truncate(args.prompt)}`,
		}),
		// The web UI has no image surface on tool cards and flattens result blocks
		// to text/JSON, so the completed card shows the text summary only; the
		// image block stays model-facing in the render output.
		presentResult: (_args, result) => ({
			card: "generic" as const,
			content: result.content.filter((block) => block.type === "text"),
		}),
		async execute(args, exec) {
			// Validate the prompt even when references cannot be resolved.
			buildImageGenerateBody(args);
			const references = await resolveReferenceImages(
				args.referenceImages,
				options.resolveAttachments?.(),
				exec.signal,
			);
			const selection = await selectImageProvider(
				args,
				options,
				exec.agent?.session.header?.createdAt,
			);
			const response = await requestImage(selection, {
				args,
				references,
				options,
				imagePool,
				exec,
				fetchFn: options.fetchFn ?? proxiedFetch,
			});
			const images = parseImageGenerateResponse(await response.json());
			const saved = await saveGeneratedImages(
				images,
				options.imagesDir ?? imagesDirectory(),
			);
			const refs = await attachGeneratedImages(images, saved, options, exec);
			const revisedPrompt = images.find(
				(image) => image.revisedPrompt !== undefined,
			)?.revisedPrompt;
			const value: ImageGenerateValue = {
				paths: saved.map((entry) => entry.path),
				...(refs.length > 0 ? { images: refs } : {}),
				...(revisedPrompt === undefined ? {} : { revisedPrompt }),
			};
			// Nested (Code Mode) dispatches need no defer here: the harness's code
			// mode already defers any image-bearing sub-result as a user message, so
			// deferring again would inject the same attachment twice.
			return value;
		},
	});
}

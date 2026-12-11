/**
 * image_generate のエンドポイント定数、リクエスト本文の組み立て、参照画像の解決、レスポンスの解析
 */

import type {
	AttachmentStore,
	ImageAttachmentRef,
} from "@deepseek-ai/dsh-attachment";
import { AttachmentId } from "@deepseek-ai/dsh-attachment";
import type { ContentBlock } from "@deepseek-ai/dsh-llm";

/**
 * Codex の画像生成リクエストを POST するエンドポイント
 */
export const IMAGE_GENERATE_URL =
	"https://chatgpt.com/backend-api/codex/images/generations";

/**
 * Codex 画像編集エンドポイント
 */
export const IMAGE_EDIT_URL =
	"https://chatgpt.com/backend-api/codex/images/edits";

/**
 * Codex のサブスクリプション用エンドポイントで提供する画像モデル
 */
export const IMAGE_GENERATE_MODEL = "gpt-image-2";

/**
 * Grok の画像生成リクエストを POST するエンドポイント
 */
export const GROK_IMAGE_GENERATE_URL = "https://api.x.ai/v1/images/generations";

/**
 * Grok 画像編集エンドポイント
 */
export const GROK_IMAGE_EDIT_URL = "https://api.x.ai/v1/images/edits";

/**
 * Grok のサブスクリプション用エンドポイントで提供する画像モデル
 */
export const GROK_IMAGE_GENERATE_MODEL = "grok-imagine-image-2.0";

/**
 * 画像生成リクエスト 1 回分の送信本文
 */
export interface ImageGenerateRequestBody {
	prompt: string;
	model: string;
	size?: string;
	quality?: string;
}

/**
 * 両プロバイダーのリクエスト本文の組み立てで共通して使う、ツール自体の引数の型
 */
export interface ImageGenerateArgs {
	prompt: string;
	size?: "1024x1024" | "1024x1536" | "1536x1024" | "auto";
	quality?: "low" | "medium" | "high" | "auto";
	provider?: "gpt" | "grok";
	referenceImages?: ImageGenerateImageValue[];
}

/**
 * 出力スキーマで定めた正規形式の画像メタデータ
 */
export interface ImageGenerateImageValue {
	attachmentId: string;
	mediaType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
	bytes: number;
	width: number;
	height: number;
	name?: string;
	originalDimensions?: { width: number; height: number };
}

/**
 * 画像生成 1 回が成功したときの正規の出力値
 */
export interface ImageGenerateValue {
	paths: string[];
	images?: ImageGenerateImageValue[];
	revisedPrompt?: string;
}

/**
 * 上流へリクエストする前に参照画像を解決する 不正な編集で黙って生成することはしない
 *
 * @param refs - 参照画像のメタデータ
 * @param attachments - 添付ストア
 * @param signal - 中断シグナル
 * @returns 参照画像の data URL 列(参照が無ければ undefined)
 */
export async function resolveReferenceImages(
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
 * ツール引数から Codex のリクエスト本文を組み立てる
 * プロンプトが空でないことは、スキーマ DSL では表現できないためここで検証する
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

/** Codex の `size` の値と Grok のアスペクト比の対応 */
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
 * Grok の画像生成リクエスト 1 回分の送信本文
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
 * 同じツール引数から Grok のリクエスト本文を組み立てる
 * `size` は最も近い `aspect_ratio` に対応づけ、`quality` は Grok の low と medium に合わせる
 * （`high` → `medium`、`auto` → プロバイダーの既定値）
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
 * レスポンスからデコードした生成画像 1 枚
 */
export interface GeneratedImage {
	// PNG bytes.
	data: Buffer;
	// Provider-revised prompt, when the response carries one.
	revisedPrompt?: string;
}

/**
 * 画像生成レスポンスを解析し、デコード可能な画像を取り出す
 * 本文に使用可能な `b64_json` の項目がなければ例外を投げる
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
 * 添付ストアが受け付け、このツールが出力できるメディアタイプ
 */
export type GeneratedImageMediaType = "image/png" | "image/jpeg" | "image/webp";

/**
 * 生成画像のマジックバイトからメディアタイプを判定する
 *
 * Codex は PNG を返すが、
 * Grok の形式は文書化されていないため、実際のバイト列で判定する
 * 判定できない場合は、従来どおり PNG として扱う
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

/**
 * 正規化した画像メタデータを ImageBlock が持つ添付参照へ戻す
 *
 * @param image - 正規化した画像メタデータ
 * @returns 添付参照
 */
export function imageRefFromValue(
	image: ImageGenerateImageValue,
): ImageAttachmentRef {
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

/**
 * 正規化した出力値をモデル向けのテキストと画像ブロックへ射影する
 *
 * @param value - 正規化した出力値
 * @returns モデル向けのブロック列
 */
export function imageGenerateContent(
	value: ImageGenerateValue,
): ContentBlock[] {
	return [
		imageGenerateText(value),
		...(value.images ?? []).map((image) => ({
			type: "image" as const,
			attachment: imageRefFromValue(image),
		})),
	];
}

/** モデルに渡す内容と UI カードで共用する、画像生成 1 回分のテキスト要約 */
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
 * Grok の画像編集に渡す参照画像のフィールドを作る
 *
 * @param references - 参照画像の data URL 列、新規生成なら undefined
 * @returns リクエスト本文へ展開するフィールド
 */
export function grokReferenceFields(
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

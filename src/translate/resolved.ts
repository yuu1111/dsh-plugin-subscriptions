/**
 * ワイヤ形式への変換に先立ち、画像の添付参照を解決する
 *
 * ImageBlocks が持つのは添付参照
 * だけで、画像のバイト列は非同期 I/O が必要な添付サービスにある
 *
 * アダプターは純粋かつ
 * 同期的な変換処理を呼ぶ前に画像を解決する
 *
 * これにより、変換処理ではインラインの base64
 * データを含む {@link ResolvedImagePart} を扱える
 */

import type {
	AttachmentStore,
	ImageAttachmentRef,
} from "@deepseek-ai/dsh-attachment";
import * as llm from "@deepseek-ai/dsh-llm";
import type {
	CompatibleContentBlock as ContentBlock,
	CompatibleMessage as Message,
	LegacyToolResultBlock as ToolResultBlock,
} from "../core/compat.js";
import { defined } from "../core/defined.js";
import { llmErrorFromFailure } from "../core/errors.js";

/**
 * 送信用に、画像のバイト列をインラインの base64 データに解決済みの画像ブロック
 */
export interface ResolvedImagePart {
	type: "image";
	// MIME type verified by the attachment service (e.g. `image/png`).
	mediaType: string;
	// Base64-encoded image bytes.
	dataBase64: string;
}

/**
 * 変換処理への入力ブロック
 *
 * 画像を事前に解決したハーネスのブロック
 */
export type TranslatableBlock =
	| Exclude<ContentBlock, ToolResultBlock>
	| ResolvedImagePart
	| ResolvedToolResultBlock;

/**
 * ツール結果にも、添付サービスに保存された画像が含まれる場合がある
 */
export interface ResolvedToolResultBlock
	extends Omit<ToolResultBlock, "content"> {
	content: readonly TranslatableBlock[];
}

/**
 * ツール結果に含まれる解決済み画像を、見出しテキスト付きのブロック列にする
 *
 * @param toolCallId - 対応するツール呼び出し ID
 * @param content - ツール結果のブロック
 * @returns 画像がなければ空配列、あれば見出しと画像のブロック列
 */
function toolResultImageBlocks(
	toolCallId: unknown,
	content: readonly TranslatableBlock[],
): TranslatableBlock[] {
	const parts = content.filter(
		(part): part is ResolvedImagePart =>
			part.type === "image" && "dataBase64" in part,
	);
	if (parts.length === 0) {
		return [];
	}
	return [
		{
			type: "text",
			text: `Images from tool result ${String(toolCallId)}:`,
		},
		...parts,
	];
}

/**
 * ツール出力がテキスト専用のワイヤ形式では、画像を後続のユーザーターンに入れる
 * 連続するすべてのユーザーメッセージを処理するまでそのターンを送らない
 *
 * 並列実行した
 * ツールの結果は別々のハーネスメッセージで届くことがあり、画像入りのユーザー
 * メッセージをツール呼び出しと結果の対応の途中に挟んではならないため
 *
 * @param messages - 変換対象のメッセージ
 * @returns 画像を後続のユーザーターンへ移したメッセージ
 */
export function withToolResultImages(
	messages: readonly TranslatableMessage[],
): TranslatableMessage[] {
	const out: TranslatableMessage[] = [];
	let images: TranslatableBlock[] = [];
	const flush = (): void => {
		if (images.length > 0) {
			out.push({ role: "user", content: images });
		}
		images = [];
	};
	for (const message of messages) {
		if (message.role === "assistant") {
			flush();
		}
		out.push(message);
		if (message.role === "tool") {
			images.push(
				...toolResultImageBlocks(message.toolCallId, message.content),
			);
		}
		for (const block of message.content) {
			if (block.type === "tool-result") {
				images.push(...toolResultImageBlocks(block.toolCallId, block.content));
			}
		}
	}
	flush();
	return out;
}

/**
 * 変換処理への入力メッセージ
 *
 * ロールと、画像を解決済みのブロックで構成する
 */
export interface TranslatableMessage {
	role: "system" | "developer" | "user" | "assistant" | "tool";
	content: readonly TranslatableBlock[];
	// First-class tool result correlation in current harness messages.
	toolCallId?: string;
	// Chat Completions correlation in imported histories.
	tool_call_id?: string;
	isError?: boolean;
	// Preserved for adapters whose provider-private replay metadata is required.
	source?: NonNullable<Message["source"]>;
}

/**
 * ルートごとの送信画像サイズの上限
 *
 * 保存済みの添付ファイルは変更しない
 */
export interface ImageRequestLimit {
	// Longest edge in pixels an image may be sent at.
	maxEdge: number;
	// Encoded-byte target before base64 expansion.
	maxBytes: number;

	// Stored size above which an image within `maxEdge` is still re-encoded at
	// its own dimensions, and the byte target for every re-encoded image. Lossless
	// screenshots run 2–4MB each, so without it a few of them exhaust a route's
	// request image budget and older images are omitted. Absent means only
	// oversized edges trigger a re-encode.
	softBytes?: number;
}

/**
 * ホストのオフロード用プレースホルダーに記載する、画像1件のツール実行環境での読み取りパス
 */
export interface ImageAccess {
	readonlyPath: string;
}

/**
 * ホスト上の絶対パス1件を現在のツール実行環境のパスに変換する
 */
export type HostPathMapper = (hostPath: string) => string | undefined;

/**
 * ホストの画像オフロード実行処理が、保持している最も古い画像をテキストに置き換えて
 * 再試行する失敗コード（dsh-llm 0.2+ の `IMAGE_OFFLOAD_REQUIRED_CODE`）
 * 古いホストでもビルド時にリンクできるよう、値を直接記述する
 */
export const IMAGE_OFFLOAD_REQUIRED = "IMAGE_OFFLOAD_REQUIRED";

/**
 * インストール済みのホストが画像のオフロードを記録できるかどうか
 *
 * 実行処理の追加前の
 * ホストは画像に `offloaded` を記録しない
 *
 * そのようなホストにオフロードを求めると、
 * 画像データは減らず、後続のリクエストがすべて失敗する
 *
 * @returns ホストが画像オフロードに対応していれば true
 */
export function hostSupportsImageOffload(): boolean {
	const exports: object = llm;
	return (
		"IMAGE_OFFLOAD_REQUIRED_CODE" in exports &&
		exports.IMAGE_OFFLOAD_REQUIRED_CODE === IMAGE_OFFLOAD_REQUIRED &&
		"offloadedImageText" in exports &&
		typeof exports.offloadedImageText === "function"
	);
}

/**
 * 解決済みリクエストの画像データを `maxBase64Bytes` に収めるために、引き続きインラインで
 * 送信している画像のうち古いものから何件オフロードする必要があるかを求める
 *
 * 収まって
 * いればゼロ
 *
 * アシスタントメッセージを除き、リクエスト内を深さ優先でたどって数える
 * この順序は、ホストの実行処理が画像を選ぶ順序と同じ
 *
 * @param messages - {@link resolveImages} で解決済みのリクエスト
 * @param maxBase64Bytes - ルートで送信できるインライン画像データの合計上限
 * @returns オフロードが必要な画像の数
 */
export function requiredImageOffloadCount(
	messages: readonly TranslatableMessage[],
	maxBase64Bytes: number,
): number {
	const lengths: number[] = [];
	const visit = (blocks: readonly TranslatableBlock[]): void => {
		for (const block of blocks) {
			if (block.type === "image" && "dataBase64" in block) {
				lengths.push(block.dataBase64.length);
			} else if (block.type === "tool-result") {
				visit(block.content);
			}
		}
	};
	for (const message of messages) {
		if (message.role !== "assistant") {
			visit(message.content);
		}
	}
	let excess = lengths.reduce((sum, bytes) => sum + bytes, 0) - maxBase64Bytes;
	let count = 0;
	while (excess > 0 && count < lengths.length) {
		excess -= defined(lengths[count], "lengths[count] is missing");
		count += 1;
	}
	return count;
}

/**
 * 各世代のホストで使うフィールドをすべて含む、リクエスト画像の変換設定
 */
export interface ImageRequestProjection {
	width: number;
	height: number;
	// DSH 0.1.x pixel budget.
	maxPixels: number;
	// DSH 0.1.7–0.2.2 byte target.
	maxBytes: number;
	// DSH 0.2.3+ hard encoded-byte cap: the route's own limit.
	maxImageBytes: number;
	// DSH 0.2.3+ preferred encoded-byte target, never above `maxImageBytes`.
	imageTargetBytes: number;
}

/**
 * サイズが上限を超えた画像1件のリクエスト用の射影
 *
 * 収まる場合は undefined
 * 画像の長辺が `maxEdge` を超えるか、保存済みのバイト数が `softBytes` を超えると上限超過と
 * 判定する
 *
 * 後者では画像の縦横のサイズを維持して再エンコードだけ行う
 *
 * DSH 0.1.7 より前の
 * ホストは画素数の上限（`maxPixels`）を、それ以降は目標の縦横サイズ（`width`/`height`）を
 * 読み取る
 *
 * DSH 0.2.3 ではバイト数の設定を厳密な上限（`maxImageBytes`）と目安になる
 * 目標値（`imageTargetBytes`）に分け、これらが欠けた変換設定を拒否する
 *
 * それ以前のホストは
 * 単一の `maxBytes` を読み取る
 *
 * 各ホストは自分が使うフィールドだけを検証するので、
 * 1つの射影にすべてのフィールドを含める
 *
 * @param ref - 画像参照
 * @param limit - ルートの画像制限
 * @returns リクエスト用の射影、収まる場合は undefined
 */
export function imageRequestTarget(
	ref: { width: number; height: number; bytes?: number },
	limit: ImageRequestLimit,
): ImageRequestProjection | undefined {
	const maxBytes =
		limit.softBytes === undefined
			? limit.maxBytes
			: Math.min(limit.maxBytes, limit.softBytes);
	const budget = {
		maxBytes,
		maxImageBytes: limit.maxBytes,
		imageTargetBytes: maxBytes,
	};
	const longEdge = Math.max(ref.width, ref.height);
	if (!(longEdge > limit.maxEdge)) {
		if (
			limit.softBytes === undefined ||
			!(ref.bytes !== undefined && ref.bytes > maxBytes)
		) {
			return undefined;
		}
		return {
			width: ref.width,
			height: ref.height,
			maxPixels: ref.width * ref.height,
			...budget,
		};
	}
	const short = (edge: number): number =>
		Math.max(1, Math.floor((edge * limit.maxEdge) / longEdge));
	const width = ref.width >= ref.height ? limit.maxEdge : short(ref.width);
	const height = ref.width >= ref.height ? short(ref.height) : limit.maxEdge;
	return { width, height, maxPixels: width * height, ...budget };
}

/**
 * オフロード用プレースホルダーに載せる保存済み画像1件の読み取りパス
 *
 * ホストの組み込み
 * ルートと同様に、モデルが省略された画像をツールで開き直せるようにする
 *
 * ホストが
 * `resolveImageAttachmentAccess` の追加前のものだったり、マッパーが設定されていなかったり、
 * 参照を解決できなかったりした場合は undefined
 *
 * この場合、リクエストを失敗させず、
 * プレースホルダーにはパスなしの文言を使う
 *
 * @param attachments - 添付ストア
 * @param mapHostPath - ホストパスのマッパー
 * @param ref - 画像参照
 * @returns 画像の読み取りパス、解決できなければ undefined
 */
export function offloadedImageAccess(
	attachments: AttachmentStore | undefined,
	mapHostPath: HostPathMapper | undefined,
	ref: ImageAttachmentRef,
): ImageAccess | undefined {
	if (attachments === undefined || mapHostPath === undefined) {
		return undefined;
	}
	const resolve = (
		llm as {
			resolveImageAttachmentAccess?: (
				store: AttachmentStore,
				map: HostPathMapper,
				ref: ImageAttachmentRef,
			) => ImageAccess | undefined;
		}
	).resolveImageAttachmentAccess;
	if (typeof resolve !== "function") {
		return undefined;
	}
	try {
		return resolve(attachments, mapHostPath, ref);
	} catch {
		return undefined;
	}
}

/**
 * すべての ImageBlock の添付参照をインラインの base64 バイト列に解決する
 * 画像を含まないメッセージは変更せずに渡す
 *
 * 画像を含むリクエストで添付サービスを
 * 利用できない場合は、通知なしに画像を除くのではなく、明示的にエラーにする
 *
 * @param messages - リクエストの会話メッセージ
 * @param attachments - デプロイ先で設定された添付サービス
 *   利用できる場合のみ
 * @param signal - ストレージからの読み取りを中止するためのシグナル
 * @param limit - ルートごとの送信画像サイズの上限
 *   超過した画像は縮小して送信し、
 *   保存済みの添付ファイルや履歴は変更しない
 * @param mapHostPath - マウントしたファイルシステムのホストパスの変換関数
 *   指定されていれば、
 *   オフロード用プレースホルダーにモデルが開き直せる読み取り専用コピーのパスを記載する
 * @returns 変換処理向けに画像ブロックを解決した、同じメッセージ
 */
export async function resolveImages(
	messages: readonly Message[],
	attachments: AttachmentStore | undefined,
	signal?: AbortSignal,
	limit?: ImageRequestLimit,
	mapHostPath?: HostPathMapper,
): Promise<readonly TranslatableMessage[]> {
	const hasImage = (block: ContentBlock): boolean =>
		block.type === "image" ||
		(block.type === "tool-result" && block.content.some(hasImage));
	if (!messages.some((message) => message.content.some(hasImage))) {
		return messages;
	}
	const hasRetainedImage = (block: ContentBlock): boolean =>
		block.type === "image"
			? !("offloaded" in block && block.offloaded === true)
			: block.type === "tool-result" && block.content.some(hasRetainedImage);
	if (
		attachments === undefined &&
		messages.some((message) => message.content.some(hasRetainedImage))
	) {
		throw llmErrorFromFailure({
			message:
				"dsh-plugin-subscriptions: the request carries an image but no attachments service is mounted; " +
				"image input requires the harness attachment store",
			code: "UNSUPPORTED",
		});
	}
	const readForRequest = async (ref: ImageAttachmentRef) => {
		if (attachments === undefined) {
			throw llmErrorFromFailure({
				message: "No attachment service for retained image",
				code: "UNSUPPORTED",
			});
		}
		const target =
			limit === undefined ? undefined : imageRequestTarget(ref, limit);
		if (target !== undefined) {
			try {
				const version = await attachments.readImageRequest(ref, target, signal);
				return {
					data: version.data,
					mediaType: version.mediaType,
					ref: version.attachment,
				};
			} catch (error) {
				// A host that cannot derive request images keeps sending the stored bytes, as before.
				if (signal?.aborted) {
					throw error;
				}
			}
		}
		const stored = await attachments.readImage(ref, signal);
		return {
			data: stored.data,
			mediaType: stored.ref.mediaType,
			ref: stored.ref,
		};
	};
	const resolveBlock = async (
		block: ContentBlock,
		assistant = false,
	): Promise<TranslatableBlock[]> => {
		if (block.type === "tool-result") {
			return [
				{
					...block,
					content: (
						await Promise.all(block.content.map((part) => resolveBlock(part)))
					).flat(),
				},
			];
		}
		if (block.type !== "image") {
			return [block];
		}
		if ("offloaded" in block && block.offloaded === true) {
			// New hosts own the omission decision. Never restore omitted bytes,
			// including when the original attachment is no longer readable.
			const format = (
				llm as {
					offloadedImageText?: (
						ref: ImageAttachmentRef,
						access?: ImageAccess,
					) => string;
				}
			).offloadedImageText;
			return [
				{
					type: "text",
					text:
						format?.(
							block.attachment,
							offloadedImageAccess(attachments, mapHostPath, block.attachment),
						) ??
						`[image omitted to fit request image limits; ${block.attachment.attachmentId}]`,
				},
			];
		}
		const {
			data,
			mediaType: sentType,
			ref,
		} = await readForRequest(block.attachment);
		const { attachmentId, mediaType, bytes, width, height, name } = ref;
		const image: ResolvedImagePart = {
			type: "image",
			mediaType: sentType,
			dataBase64: Buffer.from(data).toString("base64"),
		};
		// Assistant replay metadata is indexed by content block. Adding a helper
		// text block here would shift every later thought signature onto the wrong
		// block. User/tool image references still carry the editing-tool hint.
		if (assistant) {
			return [image];
		}
		return [
			image,
			{
				type: "text",
				text: `Image reference (for image_generate.referenceImages): ${JSON.stringify(
					{
						attachmentId,
						mediaType,
						bytes,
						width,
						height,
						...(name === undefined ? {} : { name }),
					},
				)}`,
			},
		];
	};
	return Promise.all(
		messages.map(
			async (message): Promise<TranslatableMessage> => ({
				...message,
				content: (
					await Promise.all(
						message.content.map((block) =>
							resolveBlock(block, message.role === "assistant"),
						),
					)
				).flat(),
			}),
		),
	);
}

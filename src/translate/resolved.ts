import type {
	AttachmentStore,
	ImageAttachmentRef,
} from "@deepseek-ai/dsh-attachment";
import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import {
	LlmError,
	offloadedImageText,
	resolveImageAttachmentAccess,
	ToolCallId,
} from "@deepseek-ai/dsh-llm";
import type {
	CompatibleContentBlock,
	CompatibleMessage,
	LegacyToolResultBlock,
} from "../core/compat.js";
import { defined } from "../core/defined.js";

/**
 * 送信用に、画像のバイト列をインラインの base64 データに解決済みの画像ブロック
 */
interface ResolvedImagePart {
	type: "image";
	mediaType: string;
	dataBase64: string;
}

/**
 * 変換処理への入力ブロック
 *
 * 画像を事前に解決したハーネスのブロック
 */
type TranslatableLeaf = ContentBlock | ResolvedImagePart;

/**
 * 画像解決とツール結果の正規化を終えた変換用ブロック
 */
export type TranslatableBlock = TranslatableLeaf | ResolvedToolResultBlock;

/**
 * ツール結果にも、添付サービスに保存された画像が含まれる場合がある
 */
export interface ResolvedToolResultBlock
	extends Omit<LegacyToolResultBlock, "content"> {
	content: readonly TranslatableLeaf[];
}

type ResolvedHistoryMessage = CompatibleMessage<TranslatableLeaf>;

type ResolvedHistoryBlock = CompatibleContentBlock<TranslatableLeaf>;

/**
 * テキストだけを受け付けるプロバイダー向けに、ツール結果のテキストを連結する
 *
 * @param block - 正規化済みのツール結果
 * @returns 連結したテキスト
 */
export function toolResultText(block: ResolvedToolResultBlock): string {
	return block.content
		.map((part) => (part.type === "text" ? part.text : ""))
		.join("");
}

/**
 * ツール結果に含まれる解決済み画像を、見出しテキスト付きのブロック列にする
 *
 * @param toolCallId - 対応するツール呼び出し ID
 * @param content - ツール結果のブロック
 * @returns 画像がなければ空配列、あれば見出しと画像のブロック列
 */
function toolResultImageBlocks(
	toolCallId: string,
	content: readonly TranslatableLeaf[],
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
			text: `Images from tool result ${toolCallId}:`,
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
		for (const block of message.content) {
			if (block.type === "tool-result") {
				images.push(
					...toolResultImageBlocks(String(block.toolCallId), block.content),
				);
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
	id?: NonNullable<CompatibleMessage["id"]>;
	role: Exclude<CompatibleMessage["role"], "tool">;
	content: readonly TranslatableBlock[];
	source?: NonNullable<CompatibleMessage["source"]>;
}

/**
 * 多数の画像を含むリクエストでは、1 辺でも 2000px を超える画像があると Anthropic が拒否する
 * 以降のターンでも履歴を送るため、上限を超えるスクリーンショットが 1 枚あるだけで
 * そのセッションを使い続けられなくなる（#110）
 *
 * 画像はこの上限内で送り、エンコードした画像を 3.75MB に抑えることで、画像ごとの base64 上限である 5MB を超えないようにする
 * 1MB を超える画像は寸法を変えずに再エンコードする
 *
 * そうしないと、2〜4MB の可逆圧縮のスクリーンショットは、下記の画像用の容量枠に 5〜6 枚しか収まらず、古い画像からテキスト化することになる
 */
const CLAUDE_IMAGE_LIMIT = {
	maxEdge: 2000,
	maxBytes: 3_750_000,
	softBytes: 1_000_000,
};

/**
 * Claude のリクエストに埋め込める画像データの上限（base64 エンコード後のバイト数）
 * ターンごとに履歴を送るため、スクリーンショットが増えて API の本文上限 32MB を超えると、以降のターンも履歴の圧縮も HTTP 413 `request_too_large` で失敗する
 * 上限を超えた場合は、ホストが古い画像からテキストに置き換えて再試行する
 * 残りの 12MB はプロンプト、ツール、テキスト用に確保する
 */
export const CLAUDE_REQUEST_IMAGE_BUDGET = 20 * 1024 * 1024;

/**
 * ホスト上の絶対パス1件を現在のツール実行環境のパスに変換する
 */
export type HostPathMapper = (hostPath: string) => string | undefined;

/**
 * 解決済みリクエストの画像データを `CLAUDE_REQUEST_IMAGE_BUDGET` に収めるために、引き続きインラインで送信している画像のうち古いものから何件オフロードする必要があるかを求める
 *
 * 収まっていればゼロ
 *
 * アシスタントメッセージを除き、リクエスト内を深さ優先でたどって数える
 * この順序は、ホストの実行処理が画像を選ぶ順序と同じ
 *
 * @param messages - {@link resolveImages} で解決済みのリクエスト
 * @returns オフロードが必要な画像の数
 */
function requiredImageOffloadCount(
	messages: readonly ResolvedHistoryMessage[],
): number {
	const lengths: number[] = [];
	const visit = (blocks: readonly ResolvedHistoryBlock[]): void => {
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
	let excess =
		lengths.reduce((sum, bytes) => sum + bytes, 0) -
		CLAUDE_REQUEST_IMAGE_BUDGET;
	let count = 0;
	while (excess > 0 && count < lengths.length) {
		excess -= defined(lengths[count], "lengths[count] is missing");
		count += 1;
	}
	return count;
}

/**
 * DSH 0.2.2 系と 0.2.3 系が受け取れるリクエスト画像の変換設定
 */
interface ImageRequestProjection {
	width: number;
	height: number;
	maxBytes: number;
	maxImageBytes: number;
	imageTargetBytes: number;
}

/**
 * サイズが上限を超えた画像1件のリクエスト用の射影
 *
 * 収まる場合は undefined
 * 画像の長辺が `maxEdge` を超えるか、保存済みのバイト数が `softBytes` を超えると上限超過と判定する
 *
 * 後者では画像の縦横のサイズを維持して再エンコードだけ行う
 *
 * DSH 0.2.2 系は `maxBytes` を、0.2.3 系は `maxImageBytes` と `imageTargetBytes` を使うため、両方の形式を返す
 *
 * @param ref - 画像参照
 * @returns リクエスト用の射影、収まる場合は undefined
 */
function imageRequestTarget(ref: {
	width: number;
	height: number;
	bytes?: number;
}): ImageRequestProjection | undefined {
	const { maxEdge, maxBytes, softBytes } = CLAUDE_IMAGE_LIMIT;
	const budget = {
		maxBytes: softBytes,
		maxImageBytes: maxBytes,
		imageTargetBytes: softBytes,
	};
	const longEdge = Math.max(ref.width, ref.height);
	if (!(longEdge > maxEdge)) {
		if (!(ref.bytes !== undefined && ref.bytes > softBytes)) {
			return undefined;
		}
		return {
			width: ref.width,
			height: ref.height,
			...budget,
		};
	}
	const short = (edge: number): number =>
		Math.max(1, Math.floor((edge * maxEdge) / longEdge));
	const width = ref.width >= ref.height ? maxEdge : short(ref.width);
	const height = ref.width >= ref.height ? short(ref.height) : maxEdge;
	return { width, height, ...budget };
}

/**
 * パスの解決に失敗しても、画像のプレースホルダーはパスなしで返せるようにする
 */
function offloadedImageAccess(
	attachments: AttachmentStore | undefined,
	mapHostPath: HostPathMapper | undefined,
	ref: ImageAttachmentRef,
) {
	if (attachments === undefined || mapHostPath === undefined) {
		return undefined;
	}
	try {
		return resolveImageAttachmentAccess(attachments, mapHostPath, ref);
	} catch {
		return undefined;
	}
}

/**
 * すべての ImageBlock の添付参照をインラインの base64 バイト列に解決する
 * 画像を含まないメッセージは変更せずに渡す
 *
 * 画像を含むリクエストで添付サービスを利用できない場合は、通知なしに画像を除くのではなく、明示的にエラーにする
 *
 * @param messages - リクエストの会話メッセージ
 * @param attachments - デプロイ先で設定された添付サービス
 *   利用できる場合のみ
 * @param signal - ストレージからの読み取りを中止するためのシグナル
 * @param claude - Claude でのみ画像の縮小とオフロード済み画像のパス変換を行う
 * @returns 変換処理向けに画像ブロックを解決した、同じメッセージ
 */
async function resolveMessageImages(
	messages: readonly ResolvedHistoryMessage[],
	attachments: AttachmentStore | undefined,
	signal: AbortSignal,
	claude?: { mapHostPath: HostPathMapper | undefined },
): Promise<readonly ResolvedHistoryMessage[]> {
	const hasImage = (block: ResolvedHistoryBlock): boolean =>
		(block.type === "image" && !("dataBase64" in block)) ||
		(block.type === "tool-result" && block.content.some(hasImage));
	if (!messages.some((message) => message.content.some(hasImage))) {
		return messages;
	}
	const hasRetainedImage = (block: ResolvedHistoryBlock): boolean =>
		block.type === "image"
			? !("dataBase64" in block) && block.offloaded !== true
			: block.type === "tool-result" && block.content.some(hasRetainedImage);
	if (
		attachments === undefined &&
		messages.some((message) => message.content.some(hasRetainedImage))
	) {
		throw LlmError.fromFailure({
			message:
				"dsh-plugin-subscriptions: the request carries an image but no attachments service is mounted; " +
				"image input requires the harness attachment store",
			code: "UNSUPPORTED",
		});
	}
	const readForRequest = async (ref: ImageAttachmentRef) => {
		if (attachments === undefined) {
			throw LlmError.fromFailure({
				message: "No attachment service for retained image",
				code: "UNSUPPORTED",
			});
		}
		const target = claude === undefined ? undefined : imageRequestTarget(ref);
		if (target !== undefined) {
			try {
				const version = await attachments.readImageRequest(ref, target, signal);
				return {
					data: version.data,
					mediaType: version.mediaType,
					ref: version.attachment,
				};
			} catch (error) {
				if (signal.aborted) {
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
		block: ResolvedHistoryBlock,
		assistant = false,
	): Promise<ResolvedHistoryBlock[]> => {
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
		if (block.type !== "image" || "dataBase64" in block) {
			return [block];
		}
		if (block.offloaded === true) {
			return [
				{
					type: "text",
					text: offloadedImageText(
						block.attachment,
						offloadedImageAccess(
							attachments,
							claude?.mapHostPath,
							block.attachment,
						),
					),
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
			async (message): Promise<ResolvedHistoryMessage> => ({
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

function flattenToolResult(
	result: LegacyToolResultBlock<TranslatableLeaf>,
): ResolvedToolResultBlock[] {
	const results = new Map<
		string,
		ResolvedToolResultBlock & { content: TranslatableLeaf[] }
	>();
	const visit = (block: LegacyToolResultBlock<TranslatableLeaf>): void => {
		const id = String(block.toolCallId);
		let current = results.get(id);
		if (current === undefined) {
			current = { ...block, content: [] };
			results.set(id, current);
		}
		if (block.isError === true) {
			current.isError = true;
		}
		for (const part of block.content) {
			if (part.type === "tool-result") {
				visit(part);
			} else {
				current.content.push(part);
			}
		}
	};
	visit(result);
	return [...results.values()];
}

function isTranslatable(
	message: ResolvedHistoryMessage,
): message is TranslatableMessage {
	return (
		message.role !== "tool" &&
		message.content.every(
			(block) =>
				block.type !== "tool-result" ||
				block.content.every((part) => part.type !== "tool-result"),
		)
	);
}

function normalizeMessages(
	messages: readonly ResolvedHistoryMessage[],
): readonly TranslatableMessage[] {
	return messages.every(isTranslatable)
		? messages
		: messages.map(normalizeMessage);
}

function normalizeMessage(
	message: ResolvedHistoryMessage,
): TranslatableMessage {
	if (message.role === "tool") {
		const id =
			message.toolCallId ??
			message.tool_call_id ??
			(message.source?.kind === "tool"
				? String(message.source.callId)
				: undefined);
		if (id === undefined) {
			if (
				message.isError !== true &&
				message.content.length > 0 &&
				message.content.every((part) => part.type === "tool-result")
			) {
				return {
					...message,
					role: "user",
					content: message.content.flatMap(flattenToolResult),
				};
			}
			throw new LlmError("tool result has no call id", "INVALID_REQUEST");
		}
		return {
			...message,
			role: "user",
			content: flattenToolResult({
				type: "tool-result",
				toolCallId: ToolCallId(id),
				content: message.content,
				...(message.isError === undefined ? {} : { isError: message.isError }),
			}),
		};
	}
	return {
		...message,
		role: message.role,
		content: message.content.flatMap((block): TranslatableBlock[] =>
			block.type === "tool-result" ? flattenToolResult(block) : [block],
		),
	};
}

/**
 * 添付画像を解決し、旧形式のツール結果を変換用の形式にそろえる
 *
 * @param messages - 会話履歴
 * @param attachments - 添付ストア
 * @param signal - 読み取りを中止するシグナル
 * @returns 変換用の会話履歴
 */
export async function resolveImages(
	messages: readonly ResolvedHistoryMessage[],
	attachments: AttachmentStore | undefined,
	signal: AbortSignal,
): Promise<readonly TranslatableMessage[]> {
	const resolved = await resolveMessageImages(messages, attachments, signal);
	return normalizeMessages(resolved);
}

/**
 * ホストのオフロード順を保つため、ツール結果を平坦化する前に対象画像数を数える
 *
 * @param messages - 会話履歴
 * @param attachments - 添付ストア
 * @param signal - 読み取りを中止するシグナル
 * @param mapHostPath - ホスト上のパスをツール実行環境のパスに変換する関数
 * @returns 変換用の履歴と追加でオフロードする画像数
 */
export async function resolveClaudeImages(
	messages: readonly ResolvedHistoryMessage[],
	attachments: AttachmentStore | undefined,
	signal: AbortSignal,
	mapHostPath: HostPathMapper | undefined,
): Promise<{
	messages: readonly TranslatableMessage[];
	offloadImages: number;
}> {
	const resolved = await resolveMessageImages(messages, attachments, signal, {
		mapHostPath,
	});
	const offloadImages = requiredImageOffloadCount(resolved);
	return { messages: normalizeMessages(resolved), offloadImages };
}

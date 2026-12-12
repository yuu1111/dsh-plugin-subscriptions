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
export interface ResolvedImagePart {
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
 * ルートごとの送信画像サイズの上限
 *
 * 保存済みの添付ファイルは変更しない
 */
export interface ImageRequestLimit {
	maxEdge: number;
	maxBytes: number;

	softBytes?: number;
}

/**
 * ホスト上の絶対パス1件を現在のツール実行環境のパスに変換する
 */
export type HostPathMapper = (hostPath: string) => string | undefined;

/**
 * 解決済みリクエストの画像データを `maxBase64Bytes` に収めるために、引き続きインラインで送信している画像のうち古いものから何件オフロードする必要があるかを求める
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
	messages: readonly ResolvedHistoryMessage[],
	maxBase64Bytes: number,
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
	maxPixels: number;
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
 * DSH 0.1.7 より前のホストは画素数の上限（`maxPixels`）を、それ以降は目標の縦横サイズ（`width`/`height`）を読み取る
 *
 * DSH 0.2.3 ではバイト数の設定を厳密な上限（`maxImageBytes`）と目安になる
 * 目標値（`imageTargetBytes`）に分け、これらが欠けた変換設定を拒否する
 *
 * それ以前のホストは単一の `maxBytes` を読み取る
 *
 * 各ホストは自分が使うフィールドだけを検証するので、1つの射影にすべてのフィールドを含める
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
 * @param limit - ルートごとの送信画像サイズの上限
 *   超過した画像は縮小して送信し、
 *   保存済みの添付ファイルや履歴は変更しない
 * @param mapHostPath - マウントしたファイルシステムのホストパスの変換関数
 *   指定されていれば、
 *   オフロード用プレースホルダーにモデルが開き直せる読み取り専用コピーのパスを記載する
 * @returns 変換処理向けに画像ブロックを解決した、同じメッセージ
 */
async function resolveMessageImages(
	messages: readonly ResolvedHistoryMessage[],
	attachments: AttachmentStore | undefined,
	signal?: AbortSignal,
	limit?: ImageRequestLimit,
	mapHostPath?: HostPathMapper,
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
						offloadedImageAccess(attachments, mapHostPath, block.attachment),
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
 * @param limit - 送信画像のサイズ制限
 * @param mapHostPath - ホスト上のパスをツール実行環境のパスに変換する関数
 * @returns 変換用の会話履歴
 */
export async function resolveImages(
	messages: readonly ResolvedHistoryMessage[],
	attachments: AttachmentStore | undefined,
	signal?: AbortSignal,
	limit?: ImageRequestLimit,
	mapHostPath?: HostPathMapper,
): Promise<readonly TranslatableMessage[]> {
	const resolved = await resolveMessageImages(
		messages,
		attachments,
		signal,
		limit,
		mapHostPath,
	);
	return normalizeMessages(resolved);
}

/**
 * ホストのオフロード順を保つため、ツール結果を平坦化する前に対象画像数を数える
 *
 * @param messages - 会話履歴
 * @param attachments - 添付ストア
 * @param signal - 読み取りを中止するシグナル
 * @param limit - 送信画像のサイズ制限
 * @param mapHostPath - ホスト上のパスをツール実行環境のパスに変換する関数
 * @param maxBase64Bytes - 画像の base64 データに使える総バイト数
 * @returns 変換用の履歴と追加でオフロードする画像数
 */
export async function resolveImagesWithOffloadCount(
	messages: readonly ResolvedHistoryMessage[],
	attachments: AttachmentStore | undefined,
	signal: AbortSignal | undefined,
	limit: ImageRequestLimit,
	mapHostPath: HostPathMapper | undefined,
	maxBase64Bytes: number,
): Promise<{
	messages: readonly TranslatableMessage[];
	offloadImages: number;
}> {
	const resolved = await resolveMessageImages(
		messages,
		attachments,
		signal,
		limit,
		mapHostPath,
	);
	const offloadImages = requiredImageOffloadCount(resolved, maxBase64Bytes);
	return { messages: normalizeMessages(resolved), offloadImages };
}

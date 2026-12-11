/**
 * `image_generate` ツールのキー付き toolview
 *
 * 生成した画像を会話内に表示する
 * 呼び出し行には実行中も完了後もプロンプトを表示する
 *
 * 完了後の結果に
 * 画像ブロックがある場合は、このプラグインの ImageGallery で表示する
 * ハーネス rc.8 以降はプラットフォーム版がパッケージから値としてエクスポートされない
 * 画像データは Node 側の `/subscriptions-auth` RPC チャネルから取得する
 * 永続化された ImageAttachmentRef 自体は直接取得に使える URL ではない
 * 完了後の結果がテキストのみなら（機能を縮小した経路）、そのテキストを表示する
 * エラーの結果では、最初のエラー行を表示する
 *
 * 'tool.call.toolview' スロットの契約は ui-tool
 * （packages/client/ui-tool/src/client/contract/slots.ts）が定義する
 *
 * このパッケージでは
 * ui-tool を解決できないため、以下の SlotMap の宣言マージと ToolCallOwnerProps の
 * 構造を元の定義に合わせる（platform-modules.d.ts と同じ方法）
 */

import type { ConnectionHandle } from "@deepseek-ai/dsh-api-remotes/client";
import type { ToolCallBlock } from "@deepseek-ai/dsh-client-ui-conversation/client";
import * as primitives from "@deepseek-ai/dsh-client-ui-primitives/client";
import type { CSSProperties } from "react";
import { en } from "../../i18n/en.js";
import type { SubscriptionsKey } from "../../i18n/locales.js";
import { hostIcon } from "../../lib/host-icons.js";
import { mediaArguments } from "../../lib/media-arguments.js";
import { callSubscriptionsAuth } from "../../lib/subscriptions-rpc.js";
import type {
	ImageAttachmentRef,
	ImageLoader,
	MessageImageLabels,
} from "./ImageGallery.js";
import { ImageGallery } from "./ImageGallery.js";

/** DSH 0.1.7 で IconSparkle16 が改名されたため、名前で解決して旧ホストにも対応する */
const SparkleIcon = hostIcon(primitives, "Sparkle");

/** ui-tool の ToolCallOwnerProps に構造を合わせた型（モジュール冒頭を参照） */
interface ToolCallOwnerProps {
	callId: string;
	toolName: string;
	block: ToolCallBlock;
	cwd?: string | undefined;
	openFile: (path: string) => void;
	inspect?: (() => void) | undefined;
}

declare module "@deepseek-ai/dsh-client-ui-slots" {
	interface SlotMap {
		// Mirror of ui-tool's keyed atomic Tool view declaration (see the module header).
		"tool.call.toolview": {
			kind: "keyed";
			scope: "session";
			owner: ToolCallOwnerProps;
		};
	}
}

/**
 * {@link ImageGenerateToolview} に注入する依存関係（スロット `inject`）
 */
export interface ImageGenerateToolviewInjected {
	// Session-authorized image URL loader riding the `/subscriptions-auth` channel.
	load: ImageLoader;
}

/**
 * toolview の描画側から受け取るプロパティ
 *
 * 所有側の共有プロパティ、
 * 注入用インターフェース、フレームワークのロケール情報が同じ階層に並ぶ
 */
export type ImageGenerateToolviewProps = Partial<ToolCallOwnerProps> &
	Partial<ImageGenerateToolviewInjected> & {
		t?:
			| ((key: SubscriptionsKey, params?: Record<string, unknown>) => string)
			| undefined;
	};

/**
 * `image` エンドポイントの結果
 *
 * 型の構造は Node 側で定義する
 */
interface ImageEndpointResult {
	mediaType: string;
	dataBase64: string;
}

/**
 * `image` エンドポイントを使う ImageGallery のローダーを作る
 *
 * @param rpc - 接続の RPC 呼び出し関数
 * @returns 添付ファイルの参照からデータ URL を取得するローダー
 */
export function createImageLoader(rpc: ConnectionHandle["rpc"]): ImageLoader {
	// The host validates a full ImageAttachmentRef payload (readImage takes the
	// whole ref), so forward the attachment verbatim.
	return (attachment) =>
		callSubscriptionsAuth<ImageEndpointResult>(rpc, "image", {
			...attachment,
		}).then((result) => `data:${result.mediaType};base64,${result.dataBase64}`);
}

/**
 * 単独描画時にロケール情報が渡されない場合に使う英語の代替辞書
 * フレームワークは常に名前空間に紐づく翻訳関数を渡す
 * @param key - 辞書のキー
 * @param params - `{name}` 形式のテンプレートパラメーター
 * @returns パラメーターの値を埋め込んだテンプレート文字列
 */
function fallbackTranslate(
	key: SubscriptionsKey,
	params?: Record<string, unknown>,
): string {
	let text: string = en[key];
	for (const [name, value] of Object.entries(params ?? {})) {
		text = text.replaceAll(`{${name}}`, String(value));
	}
	return text;
}

/** 実行完了後の結果にあるテキストブロックをまとめる（テキストのみの代替経路とエラー行に使用） */
function resultText(block: ToolCallBlock): string {
	if (!("kind" in block)) {
		return "";
	}
	const parts: string[] = [];
	for (const part of block.content) {
		if (part.type === "text") {
			parts.push(part.text);
		}
	}
	if (parts.length === 0 && block.error !== undefined) {
		parts.push(`${block.error.name}: ${block.error.code}`);
	}
	return parts.join("\n");
}

/**
 * 実行完了後の結果に含まれる画像の添付一覧
 *
 * 実行中、またはテキストのみの経路では空
 */
function resultImages(
	block: ToolCallBlock,
): { attachment: ImageAttachmentRef }[] {
	if (!("kind" in block)) {
		return [];
	}
	const images: { attachment: ImageAttachmentRef }[] = [];
	for (const part of block.content) {
		if (part.type === "image") {
			images.push({ attachment: part.attachment as ImageAttachmentRef });
		}
	}
	return images;
}

const styles: Record<string, CSSProperties> = {
	container: {
		display: "flex",
		flexDirection: "column",
		gap: 6,
		padding: "4px 0",
	},
	row: { display: "flex", alignItems: "center", gap: 6, minWidth: 0 },
	icon: {
		display: "inline-flex",
		flexShrink: 0,
		color: "var(--dsw-alias-label-tertiary)",
	},
	title: {
		fontSize: 13,
		lineHeight: "20px",
		color: "var(--dsw-alias-label-primary)",
		overflow: "hidden",
		textOverflow: "ellipsis",
		whiteSpace: "nowrap",
	},
	subtle: {
		margin: 0,
		fontSize: 12,
		lineHeight: "18px",
		color: "var(--dsw-alias-label-tertiary)",
	},
	output: {
		margin: 0,
		fontSize: 12,
		lineHeight: "18px",
		color: "var(--dsw-alias-label-secondary)",
		whiteSpace: "pre-wrap",
		overflowWrap: "anywhere",
	},
	error: {
		margin: 0,
		fontSize: 12,
		lineHeight: "18px",
		color: "var(--dsw-alias-state-error-primary)",
	},
};

/**
 * `image_generate` のキー付き toolview コンポーネント
 *
 * @param props - 所有側の共有プロパティ、注入用インターフェース、ロケール情報（同じ階層に展開済み）
 * @returns 呼び出し行
 *   完了後はギャラリー、テキスト、エラー本文のいずれかを含む
 */
export function ImageGenerateToolview(props: ImageGenerateToolviewProps) {
	const { block, load } = props;
	const t = props.t ?? fallbackTranslate;
	if (block === undefined) {
		return null;
	}
	const settled = "kind" in block;
	const { prompt, references } = mediaArguments(block);
	const title = `image_generate${references > 0 ? ` (${references} ref)` : ""}: ${prompt}`;
	const images = resultImages(block);
	const text = settled ? resultText(block) : "";
	const labels: MessageImageLabels = {
		image: t("image"),
		open: t("viewImage"),
		openNamed: (name) => t("viewImageNamed", { name }),
		loading: t("imageLoading"),
		loadFailed: t("imageLoadFailed"),
		lightbox: { dialog: t("imagePreview"), close: t("imageClose") },
	};
	return (
		<div style={styles.container}>
			<div style={styles.row}>
				<span style={styles.icon}>
					<SparkleIcon size={14} />
				</span>
				<span style={styles.title}>{title}</span>
			</div>
			{!settled && <p style={styles.subtle}>{t("generating")}</p>}
			{settled && block.isError && text !== "" && (
				<p style={styles.error}>{text.split("\n", 1)[0]}</p>
			)}
			{settled && !block.isError && images.length > 0 && load !== undefined && (
				<ImageGallery images={images} load={load} labels={labels} />
			)}
			{settled && !block.isError && images.length === 0 && text !== "" && (
				<p style={styles.output}>{text}</p>
			)}
		</div>
	);
}

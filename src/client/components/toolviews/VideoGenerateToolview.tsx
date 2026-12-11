/**
 * `video_generate` ツールのキー付き toolview
 *
 * 生成した動画を会話内に表示する
 * 呼び出し行には実行中も完了後もプロンプトを表示する
 *
 * 正常に完了すると、
 * Node 側の `/subscriptions-auth` の `video` エンドポイントにファイル名だけを渡して
 * MP4 データを取得し、Blob URL を作ってブラウザー標準の `<video controls>` 要素で
 * 再生する
 *
 * トップレベルの呼び出しでは結果の表示用メタデータからファイル名を取得する
 * ネストされた呼び出し（Code Mode）ではハーネスがメタデータを生成しないため、
 * "Saved video to …" のテキスト行からファイル名を取得する
 * どちらからも取得できなければ結果のテキストを表示する
 * エラーの結果では、最初のエラー行を表示する
 *
 * 'tool.call.toolview' の SlotMap エントリーは、同じパッケージの
 * ImageGenerateToolview.tsx で宣言する（型の拡張ごとに 1 宣言）
 * このファイルでは所有側のプロパティの構造だけを合わせる
 */

import type { ConnectionHandle } from "@deepseek-ai/dsh-api-remotes/client";
import type { ToolCallBlock } from "@deepseek-ai/dsh-client-ui-conversation/client";
import * as primitives from "@deepseek-ai/dsh-client-ui-primitives/client";
import type { CSSProperties } from "react";
import { useEffect, useState } from "react";
import { en } from "../../i18n/en.js";
import type { SubscriptionsKey } from "../../i18n/locales.js";
import { hostIcon } from "../../lib/host-icons.js";
import { mediaArguments } from "../../lib/media-arguments.js";
import { callSubscriptionsAuth } from "../../lib/subscriptions-rpc.js";

/** DSH 0.1.7 で IconSparkle16 が改名されたため、名前で解決して旧ホストにも対応する */
const SparkleIcon = hostIcon(primitives, "Sparkle");

/** ui-tool の ToolCallOwnerProps に構造を合わせた型（ImageGenerateToolview を参照） */
interface ToolCallOwnerProps {
	callId: string;
	toolName: string;
	block: ToolCallBlock;
	cwd?: string | undefined;
	openFile: (path: string) => void;
	inspect?: (() => void) | undefined;
}

/**
 * Node 側の `video` エンドポイントが返す、デコード後の動画データ
 */
export interface VideoBytes {
	mediaType: string;
	dataBase64: string;
}

/**
 * {@link VideoGenerateToolview} に注入する依存関係（スロット `inject`）
 */
export interface VideoGenerateToolviewInjected {
	// Loads one generated video's bytes by bare file name.
	loadVideo: (name: string) => Promise<VideoBytes>;
}

/**
 * toolview の描画側から受け取るプロパティ
 *
 * 所有側の共有プロパティ、
 * 注入用インターフェース、フレームワークのロケール情報が同じ階層に並ぶ
 */
export type VideoGenerateToolviewProps = Partial<ToolCallOwnerProps> &
	Partial<VideoGenerateToolviewInjected> & {
		t?:
			| ((key: SubscriptionsKey, params?: Record<string, unknown>) => string)
			| undefined;
	};

/**
 * `/subscriptions-auth` の `video` エンドポイントを使う動画ローダーを作る
 *
 * @param rpc - 接続の RPC 呼び出し関数
 * @returns パスを含まないファイル名からデコード後のデータを取得するローダー
 */
export function createVideoLoader(
	rpc: ConnectionHandle["rpc"],
): (name: string) => Promise<VideoBytes> {
	return (name) => callSubscriptionsAuth<VideoBytes>(rpc, "video", { name });
}

/**
 * 単独描画時にロケール情報が渡されない場合に使う英語の代替辞書
 * フレームワークは常に名前空間に紐づく翻訳関数を渡す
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

/** 実行完了後の結果にあるテキストブロックをまとめる（代替の本文とエラー行に使用） */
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
 * 生成した動画のファイル名（パスを含まない）
 *
 * 表示用メタデータ（トップレベルの呼び出し）を
 * 優先し、なければ表示用テキストの "Saved video to …" 行から取得する
 * ネストされた呼び出しではメタデータが生成されない
 */
function resolveFileName(block: ToolCallBlock): string | undefined {
	if (!("kind" in block)) {
		return undefined;
	}
	const meta = block.meta;
	if (typeof meta === "object" && meta !== null && "fileName" in meta) {
		const fileName = meta.fileName;
		if (typeof fileName === "string" && fileName.length > 0) {
			return fileName;
		}
	}
	const match = /^Saved video to (.+\.mp4)/m.exec(resultText(block));
	const path = match?.[1];
	if (path === undefined) {
		return undefined;
	}
	return path.slice(path.lastIndexOf("/") + 1);
}

/** ブラウザー側で Buffer を使わず、base64 のデータをバイト列にデコードする */
function base64Bytes(dataBase64: string): Uint8Array {
	const binary = atob(dataBase64);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index++) {
		bytes[index] = binary.charCodeAt(index);
	}
	return bytes;
}

/** Blob URL の読み込み状態 */
type LoadState =
	| { phase: "loading" }
	| { phase: "ready"; url: string }
	| { phase: "failed"; message: string };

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
	video: {
		display: "block",
		maxWidth: 480,
		width: "100%",
		borderRadius: 8,
		backgroundColor: "var(--dsw-alias-fill-tertiary)",
	},
};

/**
 * `video_generate` のキー付き toolview コンポーネント
 *
 * @param props - 所有側の共有プロパティ、注入用インターフェース、ロケール情報（同じ階層に展開済み）
 * @returns 呼び出し行
 *   完了後はプレーヤー、テキスト、エラー本文のいずれかを含む
 */
export function VideoGenerateToolview(props: VideoGenerateToolviewProps) {
	const { block, loadVideo } = props;
	const t = props.t ?? fallbackTranslate;
	const settled = block !== undefined && "kind" in block;
	const isError = settled && block.isError;
	const fileName =
		block !== undefined && settled && !isError
			? resolveFileName(block)
			: undefined;
	const [load, setLoad] = useState<LoadState>({ phase: "loading" });

	useEffect(() => {
		if (fileName === undefined || loadVideo === undefined) {
			return;
		}
		let cancelled = false;
		let objectUrl: string | undefined;
		setLoad({ phase: "loading" });
		loadVideo(fileName).then(
			(video) => {
				if (cancelled) {
					return;
				}
				// Uint8Array#slice detaches a plain ArrayBuffer view for BlobPart.
				objectUrl = URL.createObjectURL(
					new Blob([base64Bytes(video.dataBase64).slice()], {
						type: video.mediaType,
					}),
				);
				setLoad({ phase: "ready", url: objectUrl });
			},
			(error: unknown) => {
				if (cancelled) {
					return;
				}
				setLoad({
					phase: "failed",
					message: error instanceof Error ? error.message : String(error),
				});
			},
		);
		return () => {
			cancelled = true;
			if (objectUrl !== undefined) {
				URL.revokeObjectURL(objectUrl);
			}
		};
	}, [fileName, loadVideo]);

	if (block === undefined) {
		return null;
	}
	const { prompt } = mediaArguments(block);
	const title = `video_generate: ${prompt}`;
	const text = settled ? resultText(block) : "";
	return (
		<div style={styles.container}>
			<div style={styles.row}>
				<span style={styles.icon}>
					<SparkleIcon size={14} />
				</span>
				<span style={styles.title}>{title}</span>
			</div>
			{!settled && <p style={styles.subtle}>{t("generatingVideo")}</p>}
			{settled && isError && text !== "" && (
				<p style={styles.error}>{text.split("\n", 1)[0]}</p>
			)}
			{settled &&
				!isError &&
				fileName !== undefined &&
				load.phase === "loading" && (
					<p style={styles.subtle}>{t("videoLoading")}</p>
				)}
			{settled &&
				!isError &&
				fileName !== undefined &&
				load.phase === "failed" && (
					<p style={styles.error}>
						{t("videoLoadFailed", { message: load.message })}
					</p>
				)}
			{settled &&
				!isError &&
				fileName !== undefined &&
				load.phase === "ready" && (
					<video
						style={styles.video}
						src={load.url}
						controls
						preload="metadata"
					>
						<track kind="captions" />
					</video>
				)}
			{settled && !isError && fileName === undefined && text !== "" && (
				<p style={styles.output}>{text}</p>
			)}
		</div>
	);
}

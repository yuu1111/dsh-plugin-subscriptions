/**
 * 画像生成の toolview で使う、プラグイン内の画像ギャラリー
 *
 * Web アプリ rc.8 以降、`@deepseek-ai/dsh-client-ui-attachment` のブラウザーモジュールは
 * Cordis プラグインのインターフェース（`apply`/`inject`）だけをエクスポートする
 *
 * React
 * コンポーネントはパッケージから値として取得できなくなったため、そこから `ImageGallery` を
 * インポートしても実行時には `undefined` になり、スロットのエラーバウンダリー内で
 * toolview が失敗して呼び出し行全体が消える
 *
 * このモジュールでは toolview に必要な
 * ギャラリーの機能（ローダーによるサムネイル取得、失敗時の再試行、クリックで
 * ライトボックスを開く操作）を、プラットフォーム版と同じ寸法ルールで実装し、
 * プラグインがハーネスのコンポーネントのエクスポートに依存しないようにする
 */

import type { CSSProperties } from "react";
import { useCallback, useEffect, useMemo, useState } from "react";

/**
 * ImageAttachmentRef（packages/attachment/attachment/src/types.ts）に構造を合わせた型
 * attachmentId のブランド型はコンパイル時にしか使わないため、ここでは string で足りる
 */
export interface ImageAttachmentRef {
	attachmentId: string;
	mediaType: string;
	bytes: number;
	width: number;
	height: number;
	name?: string;
}

/**
 * セッションでアクセスを認可された永続画像の URL を読み込み、データ URL または Blob URL を返す
 */
export type ImageLoader = (attachment: ImageAttachmentRef) => Promise<string>;

/**
 * 開いたプレビューに渡すライトボックスの表示文言
 */
export interface ImageLightboxLabels {
	dialog: string;
	close: string;
}

/**
 * メッセージ内の画像に添える文言
 *
 * 所有側が自分のロケール名前空間から取得する
 */
export interface MessageImageLabels {
	// Fallback display name for an unnamed image.
	image: string;
	// Thumbnail tooltip inviting the original-image preview.
	open: string;
	// Accessible thumbnail label; receives the image's display name.
	openNamed: (label: string) => string;
	// Loading placeholder shown until bytes resolve.
	loading: string;
	// Retry-control label shown when the load fails.
	loadFailed: string;
	// Lightbox strings forwarded to the opened preview.
	lightbox: ImageLightboxLabels;
}

/**
 * 画像が 1 枚のときの表示領域（プラットフォームのルール）
 *
 * 長辺は 240px とし、
 * 描画時の縦横比を [0.25, 4] に収める
 *
 * 領域からはみ出す部分は
 * `object-fit: cover` で切り抜き、画像の原寸を超えて拡大しない
 * 情報が画像の先頭にあることが多いため、極端に縦長の画像は上端を、
 * 横長の画像は左端を残す */
function singleFit(attachment: ImageAttachmentRef): {
	width: number;
	height: number;
	objectPosition: string;
} {
	const natural = attachment.width / attachment.height;
	const ratio = Math.min(4, Math.max(0.25, natural));
	const box =
		ratio >= 1
			? { width: 240, height: 240 / ratio }
			: { width: 240 * ratio, height: 240 };
	const scale = Math.min(
		1,
		attachment.width / box.width,
		attachment.height / box.height,
	);
	return {
		width: Math.max(1, Math.round(box.width * scale)),
		height: Math.max(1, Math.round(box.height * scale)),
		objectPosition: objectPositionFor(natural),
	};
}

/**
 * 極端な縦長・横長の画像で見せる位置を選ぶ
 *
 * @param natural - 画像の幅 / 高さ
 * @returns CSS の object-position 値
 */
function objectPositionFor(natural: number): string {
	if (natural < 0.25) {
		return "center top";
	}
	if (natural > 4) {
		return "left center";
	}
	return "center";
}

const styles: Record<string, CSSProperties> = {
	gallery: {
		display: "flex",
		flexWrap: "wrap",
		gap: 8,
		justifyContent: "flex-start",
	},
	frame: {
		display: "grid",
		placeItems: "center",
		overflow: "hidden",
		padding: 0,
		border: "1px solid var(--dsw-alias-border-l2-darkmode-thin)",
		borderRadius: 8,
		background: "var(--dsw-alias-interactive-bg-hover-solid)",
		cursor: "zoom-in",
	},
	tile: { width: 64, height: 64 },
	img: { width: "100%", height: "100%", objectFit: "cover", display: "block" },
	loading: {
		fontSize: 12,
		color: "var(--dsw-alias-label-tertiary)",
		padding: "0 8px",
	},
	error: {
		fontSize: 12,
		color: "var(--dsw-alias-state-error-primary)",
		cursor: "pointer",
		border: "1px solid var(--dsw-alias-border-l2-darkmode-thin)",
		borderRadius: 8,
		background: "transparent",
		padding: "6px 10px",
	},
	overlay: {
		position: "fixed",
		inset: 0,
		zIndex: 1000,
		display: "grid",
		placeItems: "center",
		background: "rgba(0, 0, 0, 0.72)",
		padding: 24,
	},
	backdrop: {
		position: "absolute",
		inset: 0,
		width: "100%",
		height: "100%",
		border: "none",
		padding: 0,
		background: "transparent",
		cursor: "default",
	},
	overlayImg: {
		position: "relative",
		maxWidth: "92vw",
		maxHeight: "92vh",
		objectFit: "contain",
		borderRadius: 4,
	},
	close: {
		position: "absolute",
		top: 12,
		right: 12,
		width: 32,
		height: 32,
		display: "grid",
		placeItems: "center",
		border: "none",
		borderRadius: "50%",
		cursor: "pointer",
		background: "rgba(255, 255, 255, 0.16)",
		color: "#fff",
		fontSize: 16,
		lineHeight: 1,
	},
};

/**
 * 原画像をビューポート全体に表示するプレビュー
 *
 * 背景か閉じるボタンをクリックするか、
 * Escape を押すと閉じる
 *
 * 画像自体では操作を受け付けず、画像をクリックしても
 * 背景のクリックとして扱わないのでプレビューは閉じない
 */
function ImageLightbox({
	src,
	alt,
	labels,
	onClose,
}: {
	src: string;
	alt: string;
	labels: ImageLightboxLabels;
	onClose: () => void;
}) {
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				onClose();
			}
		};
		window.addEventListener("keydown", onKey);
		return () => {
			window.removeEventListener("keydown", onKey);
		};
	}, [onClose]);
	return (
		<div role="dialog" aria-label={labels.dialog} style={styles.overlay}>
			<button
				type="button"
				tabIndex={-1}
				aria-hidden="true"
				style={styles.backdrop}
				onClick={onClose}
			/>
			<img src={src} alt={alt} style={styles.overlayImg} />
			<button
				type="button"
				aria-label={labels.close}
				style={styles.close}
				onClick={onClose}
			>
				×
			</button>
		</div>
	);
}

/**
 * 履歴用のコンパクトな画像表示
 *
 * 読み込みは再試行でき、クリックで
 * 原画像のプレビューを開く
 *
 * 画像が 1 枚なら `singleFit` で求めたサイズで、
 * 複数なら 1 枚ずつ固定の 64px 四方のタイルで表示する
 */
export function MessageImage({
	attachment,
	load,
	variant,
	labels,
}: {
	attachment: ImageAttachmentRef;
	load: ImageLoader;
	variant: "single" | "tile";
	labels: MessageImageLabels;
}) {
	const [src, setSrc] = useState<string | null>(null);
	const [error, setError] = useState(false);
	const [open, setOpen] = useState(false);
	// Retry re-arms the one load effect below, so every attempt — first load or
	// retry — runs under the same liveness guard and the same reset.
	const [_attempt, setAttempt] = useState(0);
	const retry = useCallback(() => {
		setAttempt((a) => a + 1);
	}, []);
	const close = useCallback(() => {
		setOpen(false);
	}, []);
	const fit = useMemo(
		() => (variant === "single" ? singleFit(attachment) : undefined),
		[attachment, variant],
	);

	useEffect(() => {
		let live = true;
		setError(false);
		setSrc(null);
		void load(attachment)
			.then((url) => {
				if (live) {
					setSrc(url);
				}
			})
			.catch(() => {
				if (live) {
					setError(true);
				}
			});
		return () => {
			live = false;
		};
	}, [attachment, load]);

	const label = attachment.name ?? labels.image;
	if (error) {
		return (
			<button type="button" style={styles.error} onClick={retry}>
				{labels.loadFailed}
			</button>
		);
	}
	const box =
		fit === undefined ? styles.tile : { width: fit.width, height: fit.height };
	return (
		<>
			<button
				type="button"
				style={{ ...styles.frame, ...box }}
				title={labels.open}
				aria-label={labels.openNamed(label)}
				onClick={() => {
					if (src !== null) {
						setOpen(true);
					}
				}}
			>
				{src === null ? (
					<span style={styles.loading}>{labels.loading}</span>
				) : (
					<img
						src={src}
						alt={label}
						style={{ ...styles.img, objectPosition: fit?.objectPosition }}
					/>
				)}
			</button>
			{open && src !== null && (
				<ImageLightbox
					src={src}
					alt={label}
					labels={labels.lightbox}
					onClose={close}
				/>
			)}
		</>
	);
}

/**
 * 折り返しのある画像一覧
 *
 * 画像が 1 枚なら大きく、複数なら 64px 四方の
 * タイルで表示する（プラットフォームのギャラリーと同じルール） */
export function ImageGallery({
	images,
	load,
	labels,
}: {
	images: readonly { attachment: ImageAttachmentRef }[];
	load: ImageLoader;
	labels: MessageImageLabels;
}) {
	if (images.length === 0) {
		return null;
	}
	const variant = images.length === 1 ? "single" : "tile";
	const seen = new Map<string, number>();
	const keyed = images.map((image) => {
		const id = image.attachment.attachmentId;
		const occurrence = seen.get(id) ?? 0;
		seen.set(id, occurrence + 1);
		return { image, key: `${id}:${occurrence}` };
	});
	return (
		<div style={styles.gallery}>
			{keyed.map(({ image, key }) => (
				<MessageImage
					key={key}
					attachment={image.attachment}
					load={load}
					variant={variant}
					labels={labels}
				/>
			))}
		</div>
	);
}

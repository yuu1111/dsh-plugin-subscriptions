import type { RefObject } from "react";
import { useLayoutEffect, useState } from "react";

/**
 * ポータルをトリガーの上に配置し、ビューポート内に収まるよう位置を制限する。
 * 上に収まらない場合はトリガーの下に配置する。
 *
 * @param anchor - トリガー要素の矩形
 * @param panel - パネルの寸法
 * @param viewport - ビューポートの寸法
 * @param gap - トリガーとの間隔
 * @param margin - ビューポート端の余白
 * @returns パネルの表示位置
 */
export function badgePosition(
	anchor: Pick<DOMRect, "left" | "top" | "bottom">,
	panel: Pick<DOMRect, "width" | "height">,
	viewport: { width: number; height: number },
	gap: number,
	margin: number,
): { left: number; top: number } {
	const clamp = (value: number, max: number) =>
		Math.max(margin, Math.min(value, Math.max(margin, max)));
	const above = anchor.top - gap - panel.height;
	const preferredTop = above >= margin ? above : anchor.bottom + gap;
	return {
		left: clamp(anchor.left, viewport.width - margin - panel.width),
		top: clamp(preferredTop, viewport.height - margin - panel.height),
	};
}

/**
 * 描画前に位置を計測し、スクロール・ビューポート・内容サイズの変化に追従する。
 *
 * @param open - パネルが開いているか
 * @param anchorRef - トリガー要素の参照
 * @param panelRef - パネル要素の参照
 * @param gap - トリガーとの間隔
 * @param margin - ビューポート端の余白
 * @returns パネルの表示位置
 */
export function useBadgePosition(
	open: boolean,
	anchorRef: RefObject<HTMLElement>,
	panelRef: RefObject<HTMLElement>,
	gap: number,
	margin: number,
): { left: number; top: number } | null {
	const [position, setPosition] = useState<{
		left: number;
		top: number;
	} | null>(null);
	useLayoutEffect(() => {
		if (!open) {
			setPosition(null);
			return;
		}
		const anchor = anchorRef.current;
		const panel = panelRef.current;
		if (anchor === null || panel === null) {
			return;
		}
		const place = () => {
			const next = badgePosition(
				anchor.getBoundingClientRect(),
				panel.getBoundingClientRect(),
				{ width: window.innerWidth, height: window.innerHeight },
				gap,
				margin,
			);
			setPosition((previous) =>
				previous?.left === next.left && previous.top === next.top
					? previous
					: next,
			);
		};
		place();
		window.addEventListener("resize", place);
		window.addEventListener("scroll", place, true);
		const observer =
			typeof ResizeObserver === "undefined"
				? undefined
				: new ResizeObserver(place);
		observer?.observe(anchor);
		observer?.observe(panel);
		return () => {
			window.removeEventListener("resize", place);
			window.removeEventListener("scroll", place, true);
			observer?.disconnect();
		};
	}, [open, anchorRef, panelRef, gap, margin]);
	return position;
}

import type { CSSProperties } from "react";

/**
 * モデルエディターの区切り線の罫線
 */
export const modelEditorBorder = "0.5px solid var(--dsw-alias-border-l2, #ddd)";

/**
 * モデルエディターで横に並べる操作群のスタイル
 */
export const modelEditorActions: CSSProperties = {
	display: "flex",
	flexWrap: "wrap",
	gap: 8,
	alignItems: "center",
};

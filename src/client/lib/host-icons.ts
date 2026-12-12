import type { IconProps } from "@deepseek-ai/dsh-client-ui-primitives/client";
import type { ComponentType } from "react";

/**
 * ホストにない装飾用グリフは、エラーで止めず何も表示しない
 */
const NoIcon: ComponentType<IconProps> = () => null;

/**
 * ホストの新旧いずれかの命名規則で 16px のグリフを取得する
 *
 * @param icons - 名前で参照するホストのプリミティブモジュール（`import * as`）
 * @param name - プレフィックスやサイズを含まないグリフ名（例: `Sparkle`）
 * @returns ホストのコンポーネント
 *   見つからなければ何も描画しないコンポーネント
 */
export function hostIcon(
	icons: object,
	name: string,
): ComponentType<IconProps> {
	const exports = icons as Record<string, ComponentType<IconProps> | undefined>;
	return exports[`Icon${name}Regular`] ?? exports[`Icon${name}16`] ?? NoIcon;
}

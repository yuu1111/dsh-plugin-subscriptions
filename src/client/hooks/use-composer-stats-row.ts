import type { RefObject } from "react";
import { useEffect, useState } from "react";

/**
 * ドックの座席要素から、ホストの統計行を探して監視する
 *
 * @param seatRef - ドック内の不可視の座席要素の参照
 * @returns 見つかった統計行、なければ null
 */
export function useComposerStatsRow(
	seatRef: RefObject<HTMLSpanElement | null>,
): HTMLElement | null {
	const [statsRow, setStatsRow] = useState<HTMLElement | null>(null);
	useEffect(() => {
		const seat = seatRef.current;
		if (seat === null) {
			return;
		}
		const scope = statsScopeOf(seat);
		if (scope === null) {
			return;
		}
		const find = (): HTMLElement | null =>
			scope.querySelector<HTMLElement>("[data-composer-stats]");
		setStatsRow(find());
		const observer = new MutationObserver(() => {
			setStatsRow(find());
		});
		observer.observe(scope, { childList: true, subtree: true });
		return () => {
			observer.disconnect();
		};
	}, [seatRef]);
	return statsRow;
}

/**
 * ドックの座席要素から最も近い、ホストの統計行を含みうる祖先（コンポーザーバー）を返す。
 * 探索は4階層までに制限し、見慣れないレイアウトでバッジが他のコンポーザーのピルを
 * 取り込まないようにする。
 *
 * @param seat - ドック内の不可視の座席要素
 * @returns 統計行を含む祖先要素。見つからなければ座席の親要素
 */
function statsScopeOf(seat: HTMLElement): HTMLElement | null {
	let node: HTMLElement | null = seat.parentElement;
	for (let depth = 0; node !== null && depth < 4; depth++) {
		if (node.querySelector("[data-composer-stats]") !== null) {
			return node;
		}
		node = node.parentElement;
	}
	return seat.parentElement;
}

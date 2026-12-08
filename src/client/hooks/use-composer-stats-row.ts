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
	// Sit on the host's stats row when there is one. Every dock entry is its
	// own row in the composer bar, so a badge rendered in place lands under the
	// shipped time/token pills; the host marks its pill row with
	// `data-composer-stats`, and rendering into it makes the badge a third pill
	// on that line. The marker is watched (the row mounts only once the session
	// has steps or tokens, and unmounts with them) and older hosts without it
	// keep the in-place row.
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
 * Nearest ancestor of the dock seat that can contain the host's stats row:
 * the composer bar. Bounded so a badge in an unfamiliar layout never adopts
 * some other composer's pills.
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

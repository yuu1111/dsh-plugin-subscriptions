import type { RefObject } from "react";
import { useEffect } from "react";

/**
 * `open` が true の間は `<dialog>` をモーダルとして表示し、false なら閉じる
 *
 * @param ref - ダイアログ要素の参照
 * @param open - ダイアログを表示するか
 */
export function useModalDialog(
	ref: RefObject<HTMLDialogElement | null>,
	open: boolean,
): void {
	useEffect(() => {
		if (open) {
			ref.current?.showModal();
		} else {
			ref.current?.close();
		}
	}, [ref, open]);
}

import type { RefObject } from "react";
import { useEffect } from "react";

/**
 * Keep a `<dialog>` modal while `open` holds and closed otherwise.
 *
 * @param ref - the dialog element.
 * @param open - whether the dialog should be shown.
 */
export function useModalDialog(
	ref: RefObject<HTMLDialogElement>,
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

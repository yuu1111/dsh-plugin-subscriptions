import { useEffect, useRef } from "react";
import { defined } from "../../core/defined.js";

/**
 * アカウント管理ダイアログをモーダルとして開閉し、閉じたら元のフォーカスへ戻す
 *
 * @returns ダイアログ要素の参照と、ダイアログが開いている間 true の参照
 */
export function useManagerDialog() {
	const dialog = useRef<HTMLDialogElement>(null);
	const alive = useRef(true);
	useEffect(() => {
		alive.current = true;
		const element = defined(dialog.current, "dialog.current is missing");
		const previous = document.activeElement;
		element.showModal();
		return () => {
			alive.current = false;
			element.close();
			if (previous instanceof HTMLElement && previous.isConnected) {
				previous.focus();
			}
		};
	}, []);
	return { dialog, alive };
}

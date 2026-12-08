import { useRef, useState } from "react";
import { useModalDialog } from "./use-modal-dialog.js";

/**
 * Antigravity 有効化確認ダイアログの状態とモーダル制御を保持する
 *
 * @returns 開閉・同意・切替中の状態、ダイアログの参照、それらの setter
 */
export function useAntigravityDialog() {
	const [antigravityConfirmOpen, setAntigravityConfirmOpen] = useState(false);
	const [antigravityAcknowledged, setAntigravityAcknowledged] = useState(false);
	const [antigravityToggleBusy, setAntigravityToggleBusy] = useState(false);
	const antigravityDialogRef = useRef<HTMLDialogElement>(null);
	useModalDialog(antigravityDialogRef, antigravityConfirmOpen);
	return {
		antigravityConfirmOpen,
		setAntigravityConfirmOpen,
		antigravityAcknowledged,
		setAntigravityAcknowledged,
		antigravityToggleBusy,
		setAntigravityToggleBusy,
		antigravityDialogRef,
	};
}

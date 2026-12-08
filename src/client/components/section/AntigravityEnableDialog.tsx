import type { RefObject } from "react";
import { sectionStyles as styles } from "../../styles/section-styles.js";
import type { SectionTranslate } from "./translate.js";

/**
 * Confirmation dialog before the opt-in Antigravity provider is enabled.
 *
 * @param props - the open flag, its acknowledgement state, and callbacks.
 * @returns the modal dialog.
 */
export function AntigravityEnableDialog(props: {
	dialogRef: RefObject<HTMLDialogElement>;
	open: boolean;
	acknowledged: boolean;
	busy: boolean;
	t: SectionTranslate;
	onAcknowledge: (value: boolean) => void;
	onDismiss: () => void;
	onConfirm: () => void;
}) {
	const {
		dialogRef,
		open,
		acknowledged,
		busy,
		t,
		onAcknowledge,
		onDismiss,
		onConfirm,
	} = props;
	return (
		<dialog
			ref={dialogRef}
			className="subscriptions-reset-dialog"
			aria-labelledby="subscriptions-antigravity-enable-title"
			onCancel={onDismiss}
			onClose={onDismiss}
			style={{
				...styles.modal,
				display: open ? "flex" : "none",
				margin: "auto",
				color: "var(--dsw-alias-label-primary)",
			}}
		>
			{open && (
				<>
					<h3
						id="subscriptions-antigravity-enable-title"
						style={{ ...styles.modalTitle, margin: 0 }}
					>
						{t("antigravityEnableConfirmTitle")}
					</h3>
					<p
						style={{
							...styles.statusLine,
							margin: "4px 0",
							color: "var(--dsw-alias-label-secondary)",
						}}
					>
						{t("antigravityEnableConfirmBody")}
					</p>
					<label
						style={{
							display: "flex",
							gap: 8,
							alignItems: "flex-start",
							fontSize: 12,
						}}
					>
						<input
							type="checkbox"
							checked={acknowledged}
							onChange={(e) => onAcknowledge(e.target.checked)}
						/>
						{t("antigravityEnableAcknowledge")}
					</label>
					<div
						className="dsh-subscription-dialog-actions"
						style={{
							...styles.actions,
							justifyContent: "flex-end",
							marginTop: 8,
						}}
					>
						<button type="button" onClick={onDismiss}>
							{t("cancel")}
						</button>
						<button
							type="button"
							className="dsh-subscription-primary"
							style={{
								opacity: acknowledged ? 1 : 0.35,
								cursor: acknowledged ? "pointer" : "not-allowed",
							}}
							disabled={!acknowledged || busy}
							onClick={onConfirm}
						>
							{t("antigravityEnableConfirm")}
						</button>
					</div>
				</>
			)}
		</dialog>
	);
}

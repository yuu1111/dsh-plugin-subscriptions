import type { RefObject } from "react";
import { sectionStyles as styles } from "../../styles/section-styles.js";
import type { SectionTranslate } from "./translate.js";

/**
 * リセット確認ダイアログに表示する、使用前のリセットクレジット情報
 */
export interface ResetConfirmation {
	account: string;
	ticket: string;
	expiresAt: number;
	creditExpiresAt?: number;
	weeklyUsedPercent: number;
}

/**
 * Confirmation dialog before a Codex usage-limit reset credit is spent.
 *
 * @param props - the pending confirmation, its acknowledgement state, and callbacks.
 * @returns the modal dialog.
 */
export function ResetConfirmDialog(props: {
	dialogRef: RefObject<HTMLDialogElement>;
	confirmation: ResetConfirmation | undefined;
	accountLabel: string | undefined;
	acknowledged: boolean;
	busy: boolean;
	t: SectionTranslate;
	onAcknowledge: (value: boolean) => void;
	onDismiss: () => void;
	onConfirm: () => void;
}) {
	const {
		dialogRef,
		confirmation,
		accountLabel,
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
			aria-labelledby="subscriptions-reset-title"
			onCancel={onDismiss}
			onClose={onDismiss}
			style={{
				...styles.modal,
				display: confirmation ? "flex" : "none",
				margin: "auto",
				color: "var(--dsw-alias-label-primary)",
			}}
		>
			{confirmation && (
				<>
					<h3
						id="subscriptions-reset-title"
						style={{ ...styles.modalTitle, margin: 0 }}
					>
						{t("resetUseConfirmTitle")}
					</h3>
					<p style={{ ...styles.statusLine, overflowWrap: "anywhere" }}>
						{accountLabel ?? confirmation.account}
					</p>
					<div style={{ ...styles.usageMeta, gap: 12 }}>
						<span>{t("usageWeekly")}</span>
						<strong>{Math.round(confirmation.weeklyUsedPercent)}%</strong>
					</div>
					<div style={styles.usageMeta}>
						<span>
							{confirmation.creditExpiresAt === undefined
								? t("resetCreditExpiryUnknown")
								: t("resetCreditExpires", {
										date: new Date(
											confirmation.creditExpiresAt,
										).toLocaleString(),
									})}
						</span>
					</div>
					<p style={{ ...styles.statusLine, margin: "4px 0" }}>
						{t("resetUseWarning")}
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
						{t("resetUseAcknowledge")}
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
							{t("resetUseConfirm")}
						</button>
					</div>
				</>
			)}
		</dialog>
	);
}

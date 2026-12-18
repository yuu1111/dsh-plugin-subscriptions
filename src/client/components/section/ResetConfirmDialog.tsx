import type { RefObject } from "react";
import type { ResetConfirmation } from "../../../core/codex-reset.js";
import { sectionStyles as styles } from "../../styles/section-styles.js";
import type { SectionTranslate } from "./translate.js";

/**
 * リセット確認ダイアログに表示する、使用前のリセットクレジット情報
 */
export type AccountResetConfirmation = ResetConfirmation & { account: string };

const RESET_WARNING = {
	go: "resetUseWarningGo",
	pro: "resetUseWarningPro",
	plusBusiness: "resetUseWarning",
} as const;

/**
 * Codex の使用上限をリセットするクレジットを消費する前の確認ダイアログ
 *
 * @param props - 確認待ちの内容、同意の有無、各コールバック
 * @returns モーダルダイアログ
 */
export function ResetConfirmDialog(props: {
	dialogRef: RefObject<HTMLDialogElement | null>;
	confirmation: AccountResetConfirmation | undefined;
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
					{(
						[
							["usageWeekly", confirmation.weeklyUsedPercent],
							["usageSession", confirmation.sessionUsedPercent],
							["usageMonthly", confirmation.monthlyUsedPercent],
						] as const
					).map(([label, percent]) =>
						percent === undefined ? null : (
							<div key={label} style={{ ...styles.usageMeta, gap: 12 }}>
								<span>{t(label)}</span>
								<strong>{Math.round(percent)}%</strong>
							</div>
						),
					)}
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
						{t(RESET_WARNING[confirmation.planGroup])}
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

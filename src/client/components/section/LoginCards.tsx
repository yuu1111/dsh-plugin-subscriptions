import { sectionStyles } from "../../styles/section-styles.js";
import type { SectionTranslate } from "./translate.js";

/**
 * 発行済みのデバイスフロー用コードと、コピーおよびページを開くボタン
 *
 * @param props - コード、コピー済みかどうか、コピーのコールバック
 * @returns コードを表示するカード
 */
export function DeviceCodeCard(props: {
	deviceCode: { userCode: string; verificationUrl: string };
	copied: boolean;
	t: SectionTranslate;
	onCopy: () => void;
}) {
	const { deviceCode, copied, t, onCopy } = props;
	return (
		<div style={sectionStyles.deviceCode}>
			<span style={sectionStyles.statusLine}>{t("deviceCodePrompt")}</span>
			<span style={sectionStyles.deviceCodeText}>{deviceCode.userCode}</span>
			<div style={sectionStyles.actions}>
				<button type="button" onClick={onCopy}>
					{copied ? t("deviceCodeCopied") : t("deviceCodeCopy")}
				</button>
				<button
					type="button"
					onClick={() => {
						window.open(deviceCode.verificationUrl, "_blank", "noopener");
					}}
				>
					{t("deviceCodeOpenPage")}
				</button>
			</div>
		</div>
	);
}

/**
 * ログインの処理中にデバイスコードがない場合に表示する、手動貼り付け用の代替欄
 *
 * @param props - 入力途中の値と各コールバック
 * @returns 折りたたみ式の手動入力欄
 */
export function ManualLogin(props: {
	value: string;
	t: SectionTranslate;
	onChange: (value: string) => void;
	onSubmit: () => void;
}) {
	const { value, t, onChange, onSubmit } = props;
	return (
		<details style={sectionStyles.manual}>
			<summary>{t("manualSummary")}</summary>
			<div style={sectionStyles.manualRow}>
				<input
					style={sectionStyles.manualInput}
					value={value}
					placeholder={t("manualPlaceholder")}
					onChange={(event) => onChange(event.target.value)}
				/>
				<button type="button" onClick={onSubmit}>
					{t("submit")}
				</button>
			</div>
		</details>
	);
}

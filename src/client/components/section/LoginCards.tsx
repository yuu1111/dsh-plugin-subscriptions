import { sectionStyles } from "../../styles/section-styles.js";
import type { SectionTranslate } from "./translate.js";

/**
 * The pending device-flow code with its copy and open-page buttons.
 *
 * @param props - the code, its copied flag, and the copy callback.
 * @returns the code card.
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
 * The manual-paste fallback shown while a login attempt is busy without a device code.
 *
 * @param props - the draft value and its callbacks.
 * @returns the collapsible manual entry.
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

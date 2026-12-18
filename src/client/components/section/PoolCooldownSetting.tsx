import { useId } from "react";
import { sectionStyles as styles } from "../../styles/section-styles.js";
import { SettingHelp } from "../common/SettingHelp.js";
import type { SectionTranslate } from "./translate.js";

export function PoolCooldownSetting({
	t,
	enabled,
	busy,
	failed,
	onChange,
}: {
	t: SectionTranslate;
	enabled: boolean;
	busy: boolean;
	failed: boolean;
	onChange: (enabled: boolean) => void;
}) {
	const id = useId();
	return (
		<div className="dsh-subscription-settings-card" style={styles.card}>
			<div style={styles.cardHeader}>
				<input
					id={id}
					type="checkbox"
					checked={enabled}
					disabled={busy}
					onChange={(event) => onChange(event.currentTarget.checked)}
				/>
				<label htmlFor={id}>{t("poolCooldown")}</label>
				<SettingHelp
					title={t("poolCooldown")}
					hint={t("poolCooldownHint")}
					t={t}
				/>
			</div>
			{failed && (
				<p
					role="alert"
					style={{
						...styles.statusLine,
						color: "var(--dsw-alias-state-error-primary)",
					}}
				>
					{t("poolCooldownSaveFailed")}
				</p>
			)}
		</div>
	);
}

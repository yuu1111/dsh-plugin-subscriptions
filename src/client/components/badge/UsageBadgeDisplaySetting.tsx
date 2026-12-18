import type { ConnectionHandle } from "@deepseek-ai/dsh-api-remotes/client";
import type { CSSProperties } from "react";
import { useId, useState } from "react";
import type { SubscriptionsKey } from "../../i18n/locales.js";
import {
	budgetTargetLine,
	usageBadgeStyle,
} from "../../state/compact-quota-preferences.js";
import {
	setQuotaDisplayMode,
	setSidebarEntry,
	setUsageBadgeMode,
	useQuotaDisplayMode,
	useSidebarEntry,
	useUsageBadgeMode,
} from "../../state/usage-badge-preferences.js";
import { SettingHelp } from "../common/SettingHelp.js";
import { CodexNativeCompactionSetting } from "./CodexNativeCompactionSetting.js";

type Translate = (
	key: SubscriptionsKey,
	params?: Record<string, unknown>,
) => string;

function SelectChevron() {
	return (
		<svg
			aria-hidden="true"
			className="dsh-subscription-select-chevron"
			width="14"
			height="14"
			viewBox="0 0 16 16"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.6"
			strokeLinecap="round"
			strokeLinejoin="round"
		>
			<path d="m4 6 4 4 4-4" />
		</svg>
	);
}

export function UsageBadgeDisplaySetting({
	t,
	onOpenUsageDashboard,
	compactionRpc,
}: {
	t: Translate;
	onOpenUsageDashboard?: (() => void) | undefined;
	compactionRpc?: ConnectionHandle["rpc"] | undefined;
}) {
	const mode = useUsageBadgeMode();
	const quotaMode = useQuotaDisplayMode();
	const sidebarMode = useSidebarEntry();
	const badgeStyle = usageBadgeStyle.useValue();
	const budget = budgetTargetLine.useValue();
	const [failed, setFailed] = useState(false);
	const badgeId = useId();
	const quotaId = useId();
	const sidebarId = useId();
	const styleId = useId();
	const budgetId = useId();
	const saveChoice = (set: (value: string) => void, value: string) => {
		try {
			set(value);
			setFailed(false);
		} catch (error) {
			if (
				!(error instanceof DOMException) ||
				!["SecurityError", "QuotaExceededError"].includes(error.name)
			) {
				throw error;
			}
			setFailed(true);
		}
	};
	return (
		<div className="dsh-subscription-settings-card" style={styles.card}>
			<div style={styles.field}>
				<div style={styles.labelRow}>
					<label htmlFor={badgeId}>{t("usageBadgeDisplay")}</label>
					<SettingHelp
						title={t("usageBadgeDisplay")}
						hint={t("usageBadgeDisplayHint")}
						t={t}
					/>
				</div>
				<div className="dsh-subscription-select-wrap">
					<select
						id={badgeId}
						className="dsh-subscription-select"
						style={styles.select}
						aria-label={t("usageBadgeDisplay")}
						value={mode}
						onChange={(event) => {
							const value = event.currentTarget.value;
							if (value !== "recent" && value !== "hidden") {
								return;
							}
							try {
								setUsageBadgeMode(value);
								setFailed(false);
							} catch (error) {
								if (
									!(error instanceof DOMException) ||
									!["SecurityError", "QuotaExceededError"].includes(error.name)
								) {
									throw error;
								}
								setFailed(true);
							}
						}}
					>
						<option value="recent">{t("usageBadgeDisplayRecent")}</option>
						<option value="hidden">{t("usageBadgeDisplayHidden")}</option>
					</select>
					<SelectChevron />
				</div>
			</div>
			<div style={styles.field}>
				<div style={styles.labelRow}>
					<label htmlFor={quotaId}>{t("quotaDisplay")}</label>
					<SettingHelp
						title={t("quotaDisplay")}
						hint={t("quotaDisplayHint")}
						t={t}
					/>
				</div>
				<div className="dsh-subscription-select-wrap">
					<select
						id={quotaId}
						className="dsh-subscription-select"
						style={styles.select}
						aria-label={t("quotaDisplay")}
						value={quotaMode}
						onChange={(event) => {
							const value = event.currentTarget.value;
							if (value !== "used" && value !== "remaining") {
								return;
							}
							try {
								setQuotaDisplayMode(value);
								setFailed(false);
							} catch (error) {
								if (
									!(error instanceof DOMException) ||
									!["SecurityError", "QuotaExceededError"].includes(error.name)
								) {
									throw error;
								}
								setFailed(true);
							}
						}}
					>
						<option value="used">{t("quotaUsed")}</option>
						<option value="remaining">{t("quotaRemaining")}</option>
					</select>
					<SelectChevron />
				</div>
			</div>
			<div style={styles.field}>
				<div style={styles.labelRow}>
					<label htmlFor={sidebarId}>{t("sidebarEntry")}</label>
					<SettingHelp
						title={t("sidebarEntry")}
						hint={t("sidebarEntryHint")}
						t={t}
					/>
				</div>
				<div style={styles.sidebarRow}>
					<div
						className="dsh-subscription-select-wrap"
						style={styles.sidebarSelect}
					>
						<select
							id={sidebarId}
							className="dsh-subscription-select"
							style={styles.select}
							aria-label={t("sidebarEntry")}
							value={sidebarMode}
							onChange={(event) => {
								const value = event.currentTarget.value;
								if (value !== "shown" && value !== "hidden") {
									return;
								}
								try {
									setSidebarEntry(value);
									setFailed(false);
								} catch (error) {
									if (
										!(error instanceof DOMException) ||
										!["SecurityError", "QuotaExceededError"].includes(
											error.name,
										)
									) {
										throw error;
									}
									setFailed(true);
								}
							}}
						>
							<option value="shown">{t("sidebarEntryShown")}</option>
							<option value="hidden">{t("sidebarEntryHidden")}</option>
						</select>
						<SelectChevron />
					</div>
					{onOpenUsageDashboard !== undefined && (
						<button
							type="button"
							style={styles.openDashboard}
							onClick={onOpenUsageDashboard}
						>
							{t("openUsageDashboard")}
						</button>
					)}
				</div>
			</div>
			<div style={styles.field}>
				<label htmlFor={styleId}>{t("usageBadgeStyle")}</label>
				<div className="dsh-subscription-select-wrap">
					<select
						id={styleId}
						className="dsh-subscription-select"
						style={styles.select}
						value={badgeStyle}
						onChange={(event) =>
							saveChoice(usageBadgeStyle.set, event.currentTarget.value)
						}
					>
						<option value="text">{t("usageBadgeStyleText")}</option>
						<option value="compact">{t("usageBadgeStyleCompact")}</option>
					</select>
					<SelectChevron />
				</div>
			</div>
			{badgeStyle === "compact" && (
				<div style={styles.field}>
					<label htmlFor={budgetId}>{t("usageBadgeBudget")}</label>
					<div className="dsh-subscription-select-wrap">
						<select
							id={budgetId}
							className="dsh-subscription-select"
							style={styles.select}
							value={budget}
							onChange={(event) =>
								saveChoice(budgetTargetLine.set, event.currentTarget.value)
							}
						>
							<option value="on">{t("usageBadgeBudgetOn")}</option>
							<option value="off">{t("usageBadgeBudgetOff")}</option>
						</select>
						<SelectChevron />
					</div>
				</div>
			)}
			{compactionRpc !== undefined && (
				<div style={styles.field}>
					<CodexNativeCompactionSetting
						rpc={compactionRpc}
						t={t}
						chevron={<SelectChevron />}
						selectStyle={styles.select}
					/>
				</div>
			)}
			{failed && (
				<p
					role="alert"
					style={{
						...styles.hint,
						color: "var(--dsw-alias-state-error-primary)",
					}}
				>
					{t("usageBadgeDisplaySaveFailed")}
				</p>
			)}
		</div>
	);
}

const styles: Record<string, CSSProperties> = {
	card: {
		border:
			"0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l4))",
		borderRadius: "var(--dsw-radius-xl, 20px)",
		background:
			"var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2))",
		padding: "14px 16px",
		display: "flex",
		flexDirection: "column",
		gap: 12,
	},
	field: {
		display: "flex",
		flexDirection: "column",
		gap: 6,
		fontSize: 13,
		fontWeight: 500,
		lineHeight: "20px",
	},
	labelRow: { display: "flex", alignItems: "center", gap: 4 },
	sidebarRow: { display: "flex", alignItems: "center", gap: 8 },
	sidebarSelect: { flex: "1 1 auto", minWidth: 0 },
	openDashboard: { whiteSpace: "nowrap" },
	select: { width: "100%" },
	hint: {
		margin: 0,
		fontSize: 12,
		lineHeight: "18px",
		color: "var(--dsw-alias-label-tertiary)",
	},
};

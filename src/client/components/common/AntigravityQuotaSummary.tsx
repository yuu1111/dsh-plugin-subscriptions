import {
	ANTIGRAVITY_QUOTA_SCOPES,
	antigravityQuotaScope,
} from "../../../core/antigravity-model-id.js";
import type { SubscriptionsKey } from "../../i18n/locales.js";
import { withOccurrenceKeys } from "../../lib/stable-keys.js";
import { usageBarColor } from "../../lib/usage-bar.js";
import {
	type QuotaDisplayMode,
	useQuotaDisplayMode,
} from "../../state/usage-badge-preferences.js";
import type { UsageWindow } from "../../types.js";
import { quotaPercent, quotaText } from "./quota-display.js";

type Translate = (
	key: SubscriptionsKey,
	params?: Record<string, unknown>,
) => string;

/** Same 4px track as the other subscription rows; fill and value follow the active quota display mode. */
function QuotaBar({
	label,
	percent,
	color,
}: {
	label: string;
	percent: number | undefined;
	color: string;
}) {
	const width = percent ?? 0;
	return (
		<div
			role="progressbar"
			aria-label={label}
			aria-valuemin={0}
			aria-valuemax={100}
			aria-valuenow={width}
			style={{
				height: 4,
				borderRadius: 2,
				overflow: "hidden",
				background: "var(--dsw-alias-border-l2)",
				marginBottom: 2,
			}}
		>
			<div
				style={{
					width: `${width}%`,
					height: "100%",
					borderRadius: 2,
					background: color,
				}}
			/>
		</div>
	);
}

/**
 * 上限ウィンドウの種別から表示ラベルの翻訳キーを選ぶ
 *
 * @param kind - ウィンドウの種別
 * @returns 翻訳キー
 */
function windowLabelKey(
	kind: string,
): "usageWeeklyLimit" | "usageFiveHourLimit" | "usageWindow" {
	if (kind === "weekly") {
		return "usageWeeklyLimit";
	}
	if (kind === "session") {
		return "usageFiveHourLimit";
	}
	return "usageWindow";
}

function resetDuration(at: number): string {
	const minutes = Math.max(1, Math.ceil((at - Date.now()) / 60000));
	const hours = Math.floor(minutes / 60);
	if (hours >= 24) {
		return `${Math.floor(hours / 24)}d ${hours % 24}h`;
	}
	if (hours > 0) {
		return `${hours}h ${minutes % 60}m`;
	}
	return `${minutes}m`;
}

/**
 * Provider-defined shared limits, unified with the global used/remaining quota display mode.
 */
export function AntigravityQuotaSummary({
	windows,
	t,
	mode,
}: {
	windows: readonly UsageWindow[];
	t: Translate;
	mode?: QuotaDisplayMode | undefined;
}) {
	const selectedMode = useQuotaDisplayMode();
	const quotaMode = mode ?? selectedMode;
	const titles: Record<
		(typeof ANTIGRAVITY_QUOTA_SCOPES)[number],
		SubscriptionsKey
	> = {
		"Gemini Models": "usageGeminiModels",
		"Claude and GPT models": "usageClaudeGptModels",
		"Gemini 4 Argon": "usageArgon",
	};
	return (
		<div style={{ display: "grid", gap: 22, paddingTop: 10 }}>
			{ANTIGRAVITY_QUOTA_SCOPES.map((scope) => {
				const rows = windows
					.filter((window) => window.scope === scope)
					.sort(
						(a, b) =>
							(a.kind === "weekly" ? 0 : 1) - (b.kind === "weekly" ? 0 : 1),
					);
				if (!rows.length) {
					return null;
				}
				const title = t(titles[scope]);
				return (
					<section key={scope} aria-label={title}>
						<h4 style={{ margin: "0 0 10px", fontSize: 13, fontWeight: 600 }}>
							{title}
						</h4>
						<div style={{ display: "grid", gap: 14 }}>
							{withOccurrenceKeys(rows, (row) => row.kind).map(
								({ item: window, key }) => {
									const percent = quotaPercent(window.usedPercent, quotaMode);
									const color = usageBarColor(window.usedPercent);
									const label = t(
										window.kind === "weekly"
											? "usageWeeklyLimit"
											: "usageFiveHourLimit",
									);
									return (
										<div key={key} style={{ display: "grid", gap: 4 }}>
											<div
												style={{
													display: "flex",
													justifyContent: "space-between",
													alignItems: "baseline",
													gap: 16,
													fontSize: 12,
												}}
											>
												<span
													style={{ color: "var(--dsw-alias-label-secondary)" }}
												>
													{label}
												</span>
												<span
													style={{
														textAlign: "right",
														fontVariantNumeric: "tabular-nums",
														color,
													}}
												>
													{quotaText(window.usedPercent, quotaMode, t)}
													{window.resetsAt !== undefined && (
														<span
															style={{
																color: "var(--dsw-alias-label-tertiary)",
															}}
														>
															{` · ${window.resetsAt <= Date.now() ? t("quotaExpiredWindow") : resetDuration(window.resetsAt)}`}
														</span>
													)}
												</span>
											</div>
											<QuotaBar
												label={`${title} · ${label}`}
												percent={percent}
												color={color}
											/>
										</div>
									);
								},
							)}
						</div>
					</section>
				);
			})}
			{withOccurrenceKeys(
				windows.filter((window) => !antigravityQuotaScope(window.scope)),
				(window) => `${window.scope ?? ""}:${window.kind}`,
			).map(({ item: window, key }) => {
				const percent = quotaPercent(window.usedPercent, quotaMode);
				const color = usageBarColor(window.usedPercent);
				const label = t(windowLabelKey(window.kind));
				return (
					<section key={key} aria-label={`${window.scope ?? ""} · ${label}`}>
						<h4 style={{ margin: "0 0 10px", fontSize: 13, fontWeight: 600 }}>
							{window.scope}
						</h4>
						<div
							style={{
								display: "flex",
								justifyContent: "space-between",
								gap: 16,
								fontSize: 12,
							}}
						>
							<span>{label}</span>
							<span style={{ color }}>
								{quotaText(window.usedPercent, quotaMode, t)}
							</span>
						</div>
						<div style={{ marginTop: 4 }}>
							<QuotaBar
								label={`${window.scope ?? ""} · ${label}`}
								percent={percent}
								color={color}
							/>
						</div>
						{window.resetsAt !== undefined && (
							<div
								style={{
									marginTop: 4,
									textAlign: "right",
									fontSize: 12,
									color: "var(--dsw-alias-label-tertiary)",
								}}
							>
								{window.resetsAt <= Date.now()
									? t("quotaExpiredWindow")
									: t("usageResetsIn", {
											time: resetDuration(window.resetsAt),
										})}
							</div>
						)}
					</section>
				);
			})}
		</div>
	);
}

import {
	antigravityQuotaApplies,
	antigravityQuotaScope,
} from "../../../core/antigravity-model-id.js";
import { previewWindows, windowLabel } from "../../lib/usage-badge-display.js";
import type { Translate } from "../../lib/usage-badge-types.js";
import { usageBarColor } from "../../lib/usage-bar.js";
import type { QuotaDisplayMode } from "../../state/usage-badge-preferences.js";
import { useQuotaDisplayMode } from "../../state/usage-badge-preferences.js";
import { usageBadgeStyles as styles } from "../../styles/usage-badge-styles.js";
import type { SubscriptionProvider, UsageWindow } from "../../types.js";
import { AntigravityQuotaSummary } from "../common/AntigravityQuotaSummary.js";
import { quotaPercent, quotaText } from "../common/quota-display.js";

/**
 * ウィンドウ種別の表示名を返す
 *
 * @param t - 翻訳関数
 * @param kind - ウィンドウの種別
 * @returns 表示名
 */
function usageWindowKindLabel(t: Translate, kind: UsageWindow["kind"]): string {
	if (kind === "session") {
		return t("usageSession");
	}
	return kind === "weekly" ? t("usageWeekly") : t("usageWindow");
}

/** Localized label of one usage window (kind, plus the model scope when named). */
function usageWindowLabel(t: Translate, window: UsageWindow): string {
	const base = usageWindowKindLabel(t, window.kind);
	return window.scope !== undefined && window.scope !== ""
		? `${base} · ${window.scope}`
		: base;
}

function keyedWindows(items: readonly UsageWindow[]) {
	const seen = new Map<string, number>();
	return items.map((w) => {
		const base = `${w.kind}:${w.scope ?? ""}:${w.resetsAt ?? ""}`;
		const occurrence = seen.get(base) ?? 0;
		seen.set(base, occurrence + 1);
		return { w, key: `${base}:${occurrence}` };
	});
}

/**
 * Preview each account independently; remaining visible quotas stay accessible.
 */
export function AccountWindows({
	windows,
	model,
	provider,
	translate,
	mode,
}: {
	windows: readonly UsageWindow[];
	model: string | undefined;
	provider?: SubscriptionProvider;
	translate: Translate;
	mode?: QuotaDisplayMode | undefined;
}) {
	if (windows.length === 0) {
		return (
			<p style={styles.providerMeta}>{translate("usageNoVisibleModels")}</p>
		);
	}
	if (
		provider === "antigravity" &&
		windows.some((window) => antigravityQuotaScope(window.scope))
	) {
		return (
			<AntigravityQuotaSummary windows={windows} t={translate} mode={mode} />
		);
	}
	const { shown, hidden } = previewWindows(windows, model, provider);
	const rows = (items: readonly UsageWindow[]) => (
		<dl style={styles.details}>
			{keyedWindows(items).map(({ w, key }) => (
				<WindowRow
					key={key}
					label={`${usageWindowLabel(translate, w)}${model !== undefined && (provider === "antigravity" ? antigravityQuotaApplies(w.scope, model) : w.scope === model) ? ` · ${translate("usageBadgeCurrent")}` : ""}`}
					window={w}
					translate={translate}
					mode={mode}
				/>
			))}
		</dl>
	);
	return (
		<>
			{rows(shown)}
			{hidden.length > 0 && (
				<details style={styles.moreWindows}>
					<summary style={styles.moreSummary}>
						{translate("usageBadgeMoreWindows", { count: hidden.length })}
					</summary>
					{rows(hidden)}
				</details>
			)}
		</>
	);
}

/** One `dt`/`dd` pair: window name → `25% · 6d 1h`, with the bar underneath. */
function WindowRow({
	label,
	window: w,
	translate,
	mode,
}: {
	label: string;
	window: UsageWindow;
	translate: Translate;
	mode?: QuotaDisplayMode | undefined;
}) {
	const selectedMode = useQuotaDisplayMode();
	const quotaMode = mode ?? selectedMode;
	const percent = quotaPercent(w.usedPercent, quotaMode);
	return (
		<>
			<dt style={styles.dt}>{label}</dt>
			<dd style={{ ...styles.dd, color: usageBarColor(w.usedPercent) }}>
				{quotaText(w.usedPercent, quotaMode, translate)}
				{w.resetsAt !== undefined && (
					<span style={styles.reset}>
						{" "}
						·{" "}
						{w.resetsAt <= Date.now()
							? translate("quotaExpiredWindow")
							: windowLabel(w)}
					</span>
				)}
			</dd>
			<div style={styles.bar} aria-hidden>
				<div
					style={{
						...styles.barFill,
						width: `${percent ?? 0}%`,
						background: usageBarColor(w.usedPercent),
					}}
				/>
			</div>
		</>
	);
}

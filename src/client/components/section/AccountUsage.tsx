import { antigravityQuotaScope } from "../../../core/antigravity-model-id.js";
import {
	keyedUsageWindows,
	usageResetText,
	usageWindowLabel,
} from "../../lib/section-helpers.js";
import { usageBarColor } from "../../lib/usage-bar.js";
import { visibleUsageWindows } from "../../lib/usage-window-filter.js";
import type { QuotaDisplayMode } from "../../state/usage-badge-preferences.js";
import { sectionStyles } from "../../styles/section-styles.js";
import type {
	ProviderUsage,
	SubscriptionProvider,
	UsageWindow,
} from "../../types.js";
import { AntigravityQuotaSummary } from "../common/AntigravityQuotaSummary.js";
import { ProviderRefreshButton } from "../common/ProviderRefreshButton.js";
import {
	quotaPercent,
	quotaText,
	UsageFreshness,
} from "../common/quota-display.js";
import type { AccountRowProps } from "./AccountRow.js";
import { CodexCredits } from "./CodexCredits.js";
import type { SectionTranslate } from "./translate.js";

/**
 * Rows of one account's usage windows, or the Antigravity quota summary when it applies.
 *
 * @param props - the visible windows and the quota display state.
 * @returns the usage rows.
 */
function UsageWindowRows(props: {
	providerId: SubscriptionProvider;
	windows: UsageWindow[];
	quotaMode: QuotaDisplayMode;
	quotaNow: number;
	t: SectionTranslate;
}) {
	const { providerId, windows, quotaMode, quotaNow, t } = props;
	if (
		providerId === "antigravity" &&
		windows.some((window) => antigravityQuotaScope(window.scope))
	) {
		return <AntigravityQuotaSummary windows={windows} t={t} mode={quotaMode} />;
	}
	return (
		<>
			{keyedUsageWindows(windows).map(({ window, key }) => {
				const percent = quotaPercent(window.usedPercent, quotaMode);
				return (
					<div key={key} style={sectionStyles.usageRow}>
						<div style={sectionStyles.usageMeta}>
							<span>{usageWindowLabel(t, window)}</span>
							<span style={{ color: usageBarColor(window.usedPercent) }}>
								{quotaText(window.usedPercent, quotaMode, t)}
								{usageResetText(t, window, quotaNow)}
							</span>
						</div>
						<div style={sectionStyles.usageTrack} aria-hidden>
							<div
								style={{
									...sectionStyles.usageFill,
									width: `${percent ?? 0}%`,
									background: usageBarColor(window.usedPercent),
								}}
							/>
						</div>
					</div>
				);
			})}
		</>
	);
}

/**
 * Status lines of the usage block: loading, failure, and the empty-filter notice.
 *
 * @param props - the usage snapshot, error, and visible window count.
 * @returns the status paragraphs.
 */
function UsageStatusLines(props: {
	usage: ProviderUsage | undefined;
	usageError: string | undefined;
	shownCount: number;
	t: SectionTranslate;
}) {
	const { usage, usageError, shownCount, t } = props;
	const hasWindows = usage?.windows !== undefined && usage.windows.length > 0;
	return (
		<>
			{usage === undefined && usageError === undefined && (
				<p style={sectionStyles.statusLine}>{t("usageLoading")}</p>
			)}
			{usageError !== undefined && (
				<p style={sectionStyles.errorLine}>
					{t("usageError", { message: usageError })}
				</p>
			)}
			{hasWindows && shownCount === 0 && (
				<p style={sectionStyles.statusLine}>{t("usageNoVisibleModels")}</p>
			)}
		</>
	);
}

/**
 * The usage block of one account: header, freshness, windows, and Codex credits.
 *
 * @param props - the account row props.
 * @returns the usage block.
 */
export function AccountUsage(props: AccountRowProps) {
	const { providerId, account, usage, usageError, usageLoading, t } = props;
	const shownWindows = visibleUsageWindows(
		providerId,
		usage?.windows,
		props.visibleModels,
	);
	return (
		<div style={sectionStyles.usage}>
			<div style={sectionStyles.usageHeader}>
				<span style={sectionStyles.usageTitle}>{t("usageTitle")}</span>
				{usage?.plan !== undefined && (
					<span style={sectionStyles.usagePlan}>
						{t("usagePlan", { plan: usage.plan })}
					</span>
				)}
				{usage?.supported !== false && (
					<ProviderRefreshButton
						label={t("usageRefresh")}
						disabled={usageLoading}
						onClick={props.onRefreshUsage}
					/>
				)}
			</div>
			{usage && <UsageFreshness usage={usage} t={t} />}
			<UsageStatusLines
				usage={usage}
				usageError={usageError}
				shownCount={shownWindows.length}
				t={t}
			/>
			<UsageWindowRows
				providerId={providerId}
				windows={shownWindows}
				quotaMode={props.quotaMode}
				quotaNow={props.quotaNow}
				t={t}
			/>
			{providerId === "codex" && (
				<CodexCredits
					usage={usage}
					accountKey={account.key}
					resetBusy={props.resetBusy}
					resetAccount={props.resetAccount}
					resetMessage={props.resetMessage}
					onPrepareReset={props.onPrepareReset}
					t={t}
				/>
			)}
			{providerId === "codex" && usage?.resetCreditsError !== undefined && (
				<p style={sectionStyles.errorLine}>
					{t("resetCreditsError", { message: usage.resetCreditsError })}
				</p>
			)}
		</div>
	);
}

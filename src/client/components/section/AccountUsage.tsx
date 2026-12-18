import { antigravityQuotaScope } from "../../../core/antigravity-model-id.js";
import {
	keyedUsageWindows,
	usageResetText,
} from "../../lib/section/section-helpers.js";
import { usageBarColor } from "../../lib/usage/usage-bar.js";
import { usageWindowLabel } from "../../lib/usage/usage-format.js";
import { visibleUsageWindows } from "../../lib/usage/usage-window-filter.js";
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
 * アカウント 1 件の使用状況ウィンドウを行ごとに表示する
 *
 * @param props - 表示対象のウィンドウとクォータの表示状態
 * @returns 使用状況の行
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
 * 使用状況欄に表示する状態メッセージ
 *
 * @param props - 使用状況のスナップショット、エラー、表示対象のウィンドウ数
 * @returns 状態を示す段落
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
 * アカウント 1 件の使用状況欄
 *
 * @param props - アカウント行のプロパティ
 * @returns 使用状況欄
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
			{usage && <UsageFreshness usage={usage} provider={providerId} t={t} />}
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
			{(providerId === "codex" ||
				providerId === "glm" ||
				providerId === "kimi" ||
				providerId === "qwen") && (
				<CodexCredits
					usage={usage}
					accountKey={account.key}
					resetBusy={props.resetBusy}
					resetAccount={props.resetAccount}
					resetMessage={props.resetMessage}
					onPrepareReset={
						providerId === "codex" ? props.onPrepareReset : undefined
					}
					t={t}
				/>
			)}
			{usage?.resetCreditsError !== undefined && (
				<p style={sectionStyles.errorLine}>
					{t("resetCreditsError", { message: usage.resetCreditsError })}
				</p>
			)}
		</div>
	);
}

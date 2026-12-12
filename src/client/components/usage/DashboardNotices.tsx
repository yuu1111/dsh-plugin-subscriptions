import { emptyDescKey } from "../../lib/dashboard/usage-dashboard-helpers.js";
import type { Translate } from "../../lib/usage/usage-format.js";
import type {
	UsageDashboardAction,
	UsageDashboardState,
} from "../../state/usage-dashboard-state.js";

interface DashboardNoticesProps {
	state: UsageDashboardState;
	t: Translate;
	onAction: (action: UsageDashboardAction) => void;
}

/**
 * エラーと一部失敗の通知バナー
 */
export function DashboardNotices({
	state,
	t,
	onAction,
}: DashboardNoticesProps) {
	const { response, phase } = state;
	return (
		<>
			{phase === "error" && (
				<div className="dsh-usage-banner dsh-usage-banner-error" role="alert">
					<span>{t("usageViewFailed", { message: state.error ?? "" })}</span>
					<button
						type="button"
						className="dsh-usage-btn"
						onClick={() => onAction({ type: "retry" })}
					>
						{t("usageRetry")}
					</button>
				</div>
			)}
			{response !== undefined && response.errors.length > 0 && (
				<div className="dsh-usage-banner dsh-usage-banner-warn" role="status">
					<span>
						{t("usageDataErrors", { list: response.errors.join("; ") })}
					</span>
				</div>
			)}
			{state.clearErrors.length > 0 && (
				<div className="dsh-usage-banner dsh-usage-banner-warn" role="alert">
					<span>
						{t("usageClearPartial", { list: state.clearErrors.join("; ") })}
					</span>
				</div>
			)}
		</>
	);
}

interface DashboardEmptyProps {
	filteredWithUsage: boolean;
	cleared: boolean;
	t: Translate;
	onAction: (action: UsageDashboardAction) => void;
}

/**
 * 表示できる使用量が無いときの空状態
 */
export function DashboardEmpty({
	filteredWithUsage,
	cleared,
	t,
	onAction,
}: DashboardEmptyProps) {
	return (
		<div className="dsh-usage-empty">
			<h2 className="dsh-usage-empty-title">
				{filteredWithUsage ? t("usageEmptyFilter") : t("usageEmptyDashboard")}
			</h2>
			<p className="dsh-usage-empty-desc">
				{t(emptyDescKey(filteredWithUsage, cleared))}
			</p>
			{filteredWithUsage && (
				<button
					type="button"
					className="dsh-usage-btn"
					style={{ marginTop: 6 }}
					onClick={() => onAction({ type: "resetFilters" })}
				>
					{t("usageEmptyResetFilter")}
				</button>
			)}
		</div>
	);
}

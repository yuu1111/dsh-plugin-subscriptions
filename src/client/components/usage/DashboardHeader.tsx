import type { UsageDashboardResponse } from "../../../usage/dashboard/dashboard-types.js";
import type { Translate } from "../../lib/usage/usage-format.js";
import type { UsageDashboardAction } from "../../state/usage-dashboard-state.js";

function formatClockTime(ts: number): string {
	return new Date(ts).toLocaleTimeString([], {
		hour: "2-digit",
		minute: "2-digit",
	});
}

interface DashboardHeaderProps {
	response: UsageDashboardResponse | undefined;
	busy: boolean;
	t: Translate;
	onAction: (action: UsageDashboardAction) => void;
	onOpenClear: () => void;
}

/**
 * タイトルと更新・消去ボタンのヘッダー
 */
export function DashboardHeader({
	response,
	busy,
	t,
	onAction,
	onOpenClear,
}: DashboardHeaderProps) {
	return (
		<header className="dsh-usage-header">
			<div className="dsh-usage-title-group">
				<h1 className="dsh-usage-title">{t("usageDashboardTitle")}</h1>
				<p className="dsh-usage-subtitle">{t("usageDashboardSubtitle")}</p>
			</div>
			<div className="dsh-usage-header-actions">
				{response !== undefined && (
					<span className="dsh-usage-updated">
						{t("usageLastUpdated", {
							time: formatClockTime(response.generatedAt),
						})}
					</span>
				)}
				<button
					type="button"
					className="dsh-usage-btn"
					disabled={busy}
					onClick={() => onAction({ type: "refresh" })}
				>
					<svg
						aria-hidden="true"
						width="13"
						height="13"
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						strokeWidth="2"
						strokeLinecap="round"
						strokeLinejoin="round"
					>
						<path d="M21 12a9 9 0 1 1-2.64-6.36" />
						<polyline points="21 3 21 9 15 9" />
					</svg>
					{busy ? t("usageViewLoading") : t("usageRefresh")}
				</button>
				<button
					type="button"
					className="dsh-usage-btn dsh-usage-btn-danger"
					aria-haspopup="dialog"
					disabled={busy || response === undefined}
					onClick={onOpenClear}
				>
					{t("usageClearOpen")}
				</button>
			</div>
		</header>
	);
}

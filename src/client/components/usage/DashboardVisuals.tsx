import type { UsageDashboardResponse } from "../../../usage/dashboard/dashboard-types.js";
import type { DashboardSummary } from "../../lib/dashboard/usage-dashboard-helpers.js";
import type { Translate } from "../../lib/usage/usage-format.js";
import type {
	UsageDashboardAction,
	UsageDashboardState,
} from "../../state/usage-dashboard-state.js";
import { ActiveWindowsPanel } from "./ActiveWindowsPanel.js";
import { KpiCards } from "./KpiCards.js";
import { UsageCharts } from "./UsageCharts.js";
import { UsageHeatmap } from "./UsageHeatmap.js";

interface DashboardVisualsProps {
	response: UsageDashboardResponse;
	summary: DashboardSummary;
	state: UsageDashboardState;
	t: Translate;
	onAction: (action: UsageDashboardAction) => void;
}

/**
 * 要約カード、ヒートマップ、グラフ、クォータサイクルの本体表示
 */
export function DashboardVisuals({
	response,
	summary,
	state,
	t,
	onAction,
}: DashboardVisualsProps) {
	return (
		<>
			<KpiCards summary={summary} t={t} />

			<UsageHeatmap
				days={response.heatmap}
				{...(state.selectedDate === undefined
					? {}
					: { selectedDate: state.selectedDate })}
				onSelectDate={(date) =>
					onAction(
						date === undefined
							? { type: "selectDate" }
							: { type: "selectDate", date },
					)
				}
				t={t}
			/>

			<UsageCharts
				daily={response.daily}
				models={response.models}
				providerBreakdown={response.providerBreakdown}
				distributionMode={state.distributionMode}
				onDistributionMode={(mode) => onAction({ type: "distribution", mode })}
				onSelectDate={(date) => onAction({ type: "selectDate", date })}
				t={t}
			/>

			<ActiveWindowsPanel
				windows={
					response.quotaCycles.length > 0
						? response.quotaCycles
						: response.activeWindows
				}
				now={response.generatedAt}
				t={t}
			/>
		</>
	);
}

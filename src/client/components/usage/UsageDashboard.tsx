import type { ConnectionHandle } from "@deepseek-ai/dsh-api-remotes/client";
import { useUsageDashboard } from "../../hooks/use-usage-dashboard.js";
import { fallbackTranslate } from "../../lib/usage-dashboard-helpers.js";
import type { Translate } from "../../lib/usage-format.js";
import { CLEAR_CONFIRM_OPEN } from "../../state/usage-dashboard-state.js";
import { usageDashboardCss } from "../../styles/usage-dashboard-styles.js";
import { ClearUsageHistoryDialog } from "./ClearUsageHistoryDialog.js";
import { UsageDashboardView } from "./UsageDashboardView.js";

/**
 * Injected dependencies of {@link UsageDashboard} (slot `main` inject).
 */
export interface UsageDashboardInjected {
	rpc: ConnectionHandle["rpc"];
	t: Translate;
}

/**
 * UsageDashboard のプロパティ
 */
export type UsageDashboardProps = Partial<UsageDashboardInjected> & {
	// Omit outer full-viewport scroll container and padding when hosted inside SubscriptionsPage.
	embedded?: boolean;
	// Incremented by a parent tab container to trigger a silent background refresh.
	refreshKey?: number;
};

/**
 * Sidebar plugin home page for Subscription Usage.
 *
 * @param props - 注入された依存と埋め込み・更新キーの指定
 */
export function UsageDashboard(props: UsageDashboardProps) {
	const { rpc, embedded = false, refreshKey = 0 } = props;
	const t = props.t ?? fallbackTranslate;
	const {
		state,
		dispatch,
		clearTarget,
		setClearTarget,
		clearConfirm,
		setClearConfirm,
		runClear,
	} = useUsageDashboard(rpc, refreshKey);

	if (rpc === undefined) {
		return (
			<div
				className={
					embedded
						? "dsh-usage-dashboard dsh-usage-dashboard-embedded"
						: "dsh-usage-dashboard"
				}
			>
				{!embedded && <style>{usageDashboardCss}</style>}
				<div className="dsh-usage-container">
					<div className="dsh-usage-empty">
						<p className="dsh-usage-empty-desc">
							{t("usageDashboardUnavailable")}
						</p>
					</div>
				</div>
			</div>
		);
	}

	return (
		<>
			<UsageDashboardView
				state={state}
				t={t}
				embedded={embedded}
				onAction={dispatch}
				onOpenClear={() => {
					setClearTarget(state.request.provider);
					setClearConfirm(CLEAR_CONFIRM_OPEN);
				}}
			/>
			{clearConfirm !== undefined &&
				clearTarget !== undefined &&
				state.response !== undefined && (
					<ClearUsageHistoryDialog
						target={clearTarget}
						clearInfo={state.response.clearInfo}
						state={clearConfirm}
						t={t}
						onTargetChange={setClearTarget}
						onCancel={() => {
							setClearConfirm(undefined);
							setClearTarget(undefined);
						}}
						onConfirm={() => {
							void runClear();
						}}
					/>
				)}
		</>
	);
}

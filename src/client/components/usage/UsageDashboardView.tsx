import type { TrackedProvider } from "../../../usage/usage-schema.js";
import {
	accountSelectValueOf,
	hasVisibleUsageIn,
	RANGES,
} from "../../lib/usage-dashboard-helpers.js";
import type { Translate } from "../../lib/usage-format.js";
import type {
	UsageDashboardAction,
	UsageDashboardState,
} from "../../state/usage-dashboard-state.js";
import { usageDashboardCss } from "../../styles/usage-dashboard-styles.js";
import { AccountOptions, ProviderPills } from "./DashboardFilters.js";
import { DashboardHeader } from "./DashboardHeader.js";
import { DashboardEmpty, DashboardNotices } from "./DashboardNotices.js";
import { DashboardVisuals } from "./DashboardVisuals.js";

/**
 * UsageDashboard の表示部が受け取るプロパティ
 */
export interface UsageDashboardViewProps {
	state: UsageDashboardState;
	t: Translate;
	onAction: (action: UsageDashboardAction) => void;
	onOpenClear: () => void;
	embedded?: boolean;
}

/**
 * Presentational dashboard view (pure & SSR-testable without RPC or browser DOM).
 */
export function UsageDashboardView({
	state,
	t,
	onAction,
	onOpenClear,
	embedded = false,
}: UsageDashboardViewProps) {
	const { response, request, phase } = state;
	const busy = phase === "loading";

	const providerTotals = new Map<TrackedProvider, number>();
	for (const entry of response?.providers ?? []) {
		providerTotals.set(entry.provider, entry.totalTokens);
	}

	const allProviderTotal = (response?.providers ?? []).reduce(
		(sum, p) => sum + p.totalTokens,
		0,
	);
	const selectedProviderInfo =
		request.provider === "all"
			? undefined
			: response?.providers.find((p) => p.provider === request.provider);

	const handleAccountSelect = (raw: string) => {
		if (raw === "all") {
			onAction({ type: "account", account: "all" });
			return;
		}
		const sep = raw.indexOf("\u0000");
		if (sep > 0) {
			const provider = raw.slice(0, sep) as TrackedProvider;
			const account = raw.slice(sep + 1);
			if (request.provider === "all") {
				onAction({ type: "providerAccount", provider, account });
			} else {
				onAction({ type: "account", account });
			}
			return;
		}
		onAction({ type: "account", account: raw });
	};

	const summary = response?.summary;
	const hasVisibleUsage = hasVisibleUsageIn(response);
	const isFiltered =
		request.provider !== "all" ||
		request.account !== "all" ||
		request.range !== "all";
	const filteredWithUsage = allProviderTotal > 0 && isFiltered;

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
				<DashboardHeader
					response={response}
					busy={busy}
					t={t}
					onAction={onAction}
					onOpenClear={onOpenClear}
				/>

				<nav className="dsh-usage-filters" aria-label={t("providerTabs")}>
					<ProviderPills
						request={request}
						busy={busy}
						providerTotals={providerTotals}
						allProviderTotal={allProviderTotal}
						t={t}
						onAction={onAction}
					/>

					<div className="dsh-usage-filter-right">
						<select
							className="dsh-usage-select"
							aria-label={t("usageAccount")}
							value={accountSelectValueOf(request)}
							disabled={busy || response === undefined}
							onChange={(event) => handleAccountSelect(event.target.value)}
						>
							<option value="all">{t("usageAccountAll")}</option>
							<AccountOptions
								selectedProviderInfo={selectedProviderInfo}
								response={response}
								t={t}
							/>
						</select>

						<fieldset
							className="dsh-usage-segmented"
							style={{ margin: 0, minInlineSize: 0 }}
							aria-label={t("usageKind")}
						>
							{RANGES.map((item) => (
								<button
									key={item.id}
									type="button"
									className="dsh-usage-pill"
									aria-pressed={request.range === item.id}
									disabled={busy}
									onClick={() => onAction({ type: "range", range: item.id })}
								>
									{t(item.key)}
								</button>
							))}
						</fieldset>
					</div>
				</nav>

				<DashboardNotices state={state} t={t} onAction={onAction} />

				{response === undefined && phase === "loading" && (
					<div className="dsh-usage-empty" role="status">
						<p className="dsh-usage-empty-desc">{t("usageViewLoading")}</p>
					</div>
				)}

				{response !== undefined && !hasVisibleUsage && (
					<DashboardEmpty
						filteredWithUsage={filteredWithUsage}
						cleared={response.cleared}
						t={t}
						onAction={onAction}
					/>
				)}

				{response !== undefined && summary !== undefined && hasVisibleUsage && (
					<DashboardVisuals
						response={response}
						summary={summary}
						state={state}
						t={t}
						onAction={onAction}
					/>
				)}
			</div>
		</div>
	);
}

import type { UsageDashboardResponse } from "../../../usage/dashboard/dashboard-types.js";
import type { TrackedProvider } from "../../../usage/usage-schema.js";
import {
	accountLabel,
	type DashboardProviderEntry,
} from "../../lib/dashboard/usage-dashboard-helpers.js";
import {
	formatCompactTokens,
	providerDisplayName,
	TRACKED_PROVIDERS,
	type Translate,
} from "../../lib/usage/usage-format.js";
import type {
	UsageDashboardAction,
	UsageDashboardState,
} from "../../state/usage-dashboard-state.js";

interface ProviderPillsProps {
	request: UsageDashboardState["request"];
	busy: boolean;
	providerTotals: ReadonlyMap<TrackedProvider, number>;
	allProviderTotal: number;
	t: Translate;
	onAction: (action: UsageDashboardAction) => void;
}

/**
 * プロバイダーの絞り込みピル
 */
export function ProviderPills({
	request,
	busy,
	providerTotals,
	allProviderTotal,
	t,
	onAction,
}: ProviderPillsProps) {
	return (
		<fieldset
			className="dsh-usage-segmented dsh-usage-provider-pills"
			style={{ margin: 0, minInlineSize: 0 }}
			aria-label={t("providerTabs")}
		>
			<button
				type="button"
				className="dsh-usage-pill"
				aria-pressed={request.provider === "all"}
				disabled={busy}
				onClick={() => onAction({ type: "provider", provider: "all" })}
			>
				<span>{t("usageProviderAll")}</span>
				{allProviderTotal > 0 && (
					<span className="dsh-usage-pill-badge">
						{formatCompactTokens(allProviderTotal)}
					</span>
				)}
			</button>
			{TRACKED_PROVIDERS.map((entry) => {
				const total = providerTotals.get(entry.id) ?? 0;
				return (
					<button
						key={entry.id}
						type="button"
						className="dsh-usage-pill"
						aria-pressed={request.provider === entry.id}
						disabled={busy}
						onClick={() => onAction({ type: "provider", provider: entry.id })}
					>
						<span
							className="dsh-usage-dot"
							style={{ background: entry.colorVar }}
						/>
						<span>{entry.name}</span>
						{total > 0 && (
							<span className="dsh-usage-pill-badge">
								{formatCompactTokens(total)}
							</span>
						)}
					</button>
				);
			})}
		</fieldset>
	);
}

interface AccountOptionsProps {
	selectedProviderInfo: DashboardProviderEntry | undefined;
	response: UsageDashboardResponse | undefined;
	t: Translate;
}

/**
 * アカウント選択の選択肢
 */
export function AccountOptions({
	selectedProviderInfo,
	response,
	t,
}: AccountOptionsProps) {
	if (selectedProviderInfo !== undefined) {
		return selectedProviderInfo.accounts.map((acct) => (
			<option
				key={acct.key}
				value={`${selectedProviderInfo.provider}\u0000${acct.key}`}
			>
				{accountLabel(acct, t)}
			</option>
		));
	}
	return (response?.providers ?? [])
		.filter((p) => p.accounts.length > 0)
		.map((p) => (
			<optgroup key={p.provider} label={providerDisplayName(p.provider)}>
				{p.accounts.map((acct) => (
					<option
						key={`${p.provider}:${acct.key}`}
						value={`${p.provider}\u0000${acct.key}`}
					>
						{accountLabel(acct, t)}
					</option>
				))}
			</optgroup>
		));
}

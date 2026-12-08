import type { QuotaDisplayMode } from "../../state/usage-badge-preferences.js";
import { sectionStyles } from "../../styles/section-styles.js";
import type {
	AccountStatus,
	ProviderUsage,
	SubscriptionProvider,
} from "../../types.js";
import { AccountUsage } from "./AccountUsage.js";
import type { SectionTranslate } from "./translate.js";

/**
 * Props of one account row and its usage block.
 */
export interface AccountRowProps {
	providerId: SubscriptionProvider;
	account: AccountStatus;
	visibleModels: string[] | undefined;
	usage: ProviderUsage | undefined;
	usageError: string | undefined;
	usageLoading: boolean;
	quotaMode: QuotaDisplayMode;
	quotaNow: number;
	resetBusy: boolean;
	resetAccount: string | undefined;
	resetMessage: string;
	t: SectionTranslate;
	onSetDefault: () => void;
	onLogout: (display: string) => void;
	onRefreshUsage: () => void;
	onPrepareReset: () => void;
}

/**
 * One logged-in account: default star, name, plan, expiry, logout, and its usage block.
 *
 * @param props - the account, its usage state, and action callbacks.
 * @returns the account row.
 */
export function AccountRow(props: AccountRowProps) {
	const { account, usage, usageError, usageLoading, t } = props;
	const display = account.account ?? account.key;
	const showUsage =
		usage !== undefined || usageError !== undefined || usageLoading;
	return (
		<div style={sectionStyles.accountRow}>
			<div style={sectionStyles.accountHeader}>
				<button
					type="button"
					style={sectionStyles.starButton}
					title={account.isDefault ? t("defaultBadge") : t("setDefault")}
					onClick={() => {
						if (!account.isDefault) {
							props.onSetDefault();
						}
					}}
				>
					{account.isDefault ? "★" : "☆"}
				</button>
				<span style={sectionStyles.accountName}>{display}</span>
				{account.plan !== undefined && (
					<span style={sectionStyles.usagePlan}>{account.plan}</span>
				)}
				{account.expiresAt !== undefined && (
					<span style={sectionStyles.statusLine}>
						{t("accountExpires", {
							date: new Date(account.expiresAt).toLocaleString(),
						})}
					</span>
				)}
				<button
					type="button"
					style={{ marginLeft: "auto", flexShrink: 0 }}
					onClick={() => {
						props.onLogout(display);
					}}
				>
					{t("logout")}
				</button>
			</div>
			{showUsage && <AccountUsage {...props} />}
		</div>
	);
}

/**
 * Saved accounts of a disabled provider, shown with a logout button only.
 *
 * @param props - the accounts and the logout callback.
 * @returns the notice and account rows, or null when there are none.
 */
export function SavedAccounts(props: {
	accounts: AccountStatus[];
	t: SectionTranslate;
	onLogout: (account: string, display: string) => void;
}) {
	const { accounts, t, onLogout } = props;
	if (accounts.length === 0) {
		return null;
	}
	return (
		<>
			<p style={sectionStyles.statusLine}>
				{t("antigravitySavedAccounts", { count: accounts.length })}
			</p>
			{accounts.map((account) => {
				const display = account.account ?? account.key;
				return (
					<div key={account.key} style={sectionStyles.accountRow}>
						<div style={sectionStyles.accountHeader}>
							<span style={sectionStyles.accountName}>{display}</span>
							<button
								type="button"
								style={{ marginLeft: "auto", flexShrink: 0 }}
								onClick={() => {
									onLogout(account.key, display);
								}}
							>
								{t("logout")}
							</button>
						</div>
					</div>
				);
			})}
		</>
	);
}

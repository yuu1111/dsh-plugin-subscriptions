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
 * アカウント 1 件の行と使用状況欄のプロパティ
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
	onRevokeGoogleGrant?: ((display: string) => void) | undefined;
	onRefreshUsage: () => void;
	onPrepareReset: () => void;
}

/**
 * ログイン済みアカウント 1 件を表示する
 *
 * @param props - アカウント、使用状況、各操作のコールバック
 * @returns アカウントの行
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
				{props.onRevokeGoogleGrant && (
					<button
						type="button"
						onClick={() => props.onRevokeGoogleGrant?.(display)}
					>
						{t("revokeGoogleGrant")}
					</button>
				)}
			</div>
			{showUsage && <AccountUsage {...props} />}
		</div>
	);
}

/**
 * 無効になっているプロバイダーの保存済みアカウントを表示する
 *
 * @param props - アカウントの一覧とログアウトのコールバック
 * @returns 案内とアカウントの行
 *   対象がなければ null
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

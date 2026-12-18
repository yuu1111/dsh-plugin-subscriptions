import { isProviderDisabled } from "../../lib/section/providers.js";
import { dotColor, statusText } from "../../lib/section/section-helpers.js";
import type { QuotaDisplayMode } from "../../state/usage-badge-preferences.js";
import { sectionStyles as styles } from "../../styles/section-styles.js";
import type {
	ProviderStatus,
	ProviderUsage,
	SubscriptionProvider,
} from "../../types.js";
import { AccountRow, SavedAccounts } from "./AccountRow.js";
import { DeviceCodeCard, ManualLogin } from "./LoginCards.js";
import { ProviderActions } from "./ProviderActions.js";
import { AntigravityRiskNotice, ClientVersionTag } from "./StatusNotices.js";
import type { SectionTranslate } from "./translate.js";

/**
 * プロバイダーパネルの props
 */
export interface ProviderPanelProps {
	id: SubscriptionProvider;
	name: string;
	status: ProviderStatus | undefined;
	statusReady: boolean;
	showingPreview: boolean;
	activeProvider: SubscriptionProvider;
	tabIdPrefix: string;
	errorMessage: string | undefined;
	deviceCode: { userCode: string; verificationUrl: string } | undefined;
	copiedCode: SubscriptionProvider | undefined;
	manualDraft: string;
	usages: Record<string, ProviderUsage>;
	usageErrors: Record<string, string>;
	usageLoading: Record<string, boolean>;
	quotaMode: QuotaDisplayMode;
	quotaNow: number;
	resetBusy: boolean;
	resetAccount: string | undefined;
	resetMessage: string;
	antigravityToggleBusy: boolean;
	t: SectionTranslate;
	onEnable: () => void;
	onLogin: (
		provider: SubscriptionProvider,
		method?: "oauth" | "keychain",
		input?: string,
	) => void;
	onManage: (provider: { id: SubscriptionProvider; name: string }) => void;
	onDisable: () => void;
	onCancel: (provider: SubscriptionProvider) => void;
	onQwenConsoleLogin?: (account: string) => void;
	onLogout: (
		provider: SubscriptionProvider,
		account: string,
		display: string,
		name: string,
	) => void;
	onSetDefault: (provider: SubscriptionProvider, account: string) => void;
	onRevokeGoogleGrant?: (account: string, display: string) => void;
	onRefreshUsage: (provider: SubscriptionProvider, account: string) => void;
	onPrepareReset: (account: string) => void;
	onCopyCode: (provider: SubscriptionProvider, userCode: string) => void;
	onManualChange: (provider: SubscriptionProvider, value: string) => void;
	onManualSubmit: (provider: SubscriptionProvider) => void;
}

/**
 * 1 プロバイダー分のタブパネル(状態・アカウント・ログイン操作)
 *
 * @param props - プロバイダーの状態、各マップ、操作のコールバック
 * @returns タブパネル
 */
export function ProviderPanel(props: ProviderPanelProps) {
	const {
		id,
		name,
		status,
		statusReady,
		showingPreview,
		activeProvider,
		tabIdPrefix,
		errorMessage,
		deviceCode,
		copiedCode,
		manualDraft,
		usages,
		usageErrors,
		usageLoading,
		quotaMode,
		quotaNow,
		resetBusy,
		resetAccount,
		resetMessage,
		antigravityToggleBusy,
		t,
	} = props;
	const providerDisabled = isProviderDisabled(status);
	const busy = !providerDisabled && status?.busy === true;
	const accounts = status?.accounts ?? [];
	return (
		<div
			role="tabpanel"
			data-subscription-provider={id}
			id={`${tabIdPrefix}-panel-${id}`}
			aria-labelledby={`${tabIdPrefix}-tab-${id}`}
			hidden={activeProvider !== id}
		>
			<fieldset
				className="dsh-subscription-settings-card"
				style={{ ...styles.card, minWidth: 0, margin: 0 }}
				disabled={!statusReady}
				aria-busy={!statusReady && errorMessage === undefined}
			>
				<div className="dsh-subscription-provider-header">
					<div className="dsh-subscription-provider-identity">
						<div style={{ ...styles.cardHeader, flexWrap: "wrap" }}>
							<span style={{ ...styles.dot, background: dotColor(status) }} />
							<span style={styles.name}>{status?.displayName || name}</span>
							{status?.displayName && (
								<small style={styles.statusLine}>{name}</small>
							)}
							<ClientVersionTag clientVersion={status?.clientVersion} t={t} />
						</div>
						<p style={styles.statusLine}>
							{statusText(t, status)}
							{showingPreview && ` · ${t("checking")}`}
						</p>
					</div>
					<ProviderActions
						id={id}
						defaultGlmStation={status?.glmStation ?? "bigmodel"}
						providerDisabled={providerDisabled}
						busy={busy}
						accountCount={accounts.length}
						toggleBusy={antigravityToggleBusy}
						t={t}
						onEnable={props.onEnable}
						onLogin={(method, input) => {
							props.onLogin(id, method, input);
						}}
						onManage={() => props.onManage({ id, name })}
						onDisable={props.onDisable}
						onCancel={() => {
							props.onCancel(id);
						}}
					/>
				</div>
				{id === "antigravity" && <AntigravityRiskNotice t={t} />}
				{id === "qwen" &&
					!providerDisabled &&
					!busy &&
					props.onQwenConsoleLogin !== undefined &&
					accounts.map((account) => (
						<button
							key={account.key}
							type="button"
							onClick={() => props.onQwenConsoleLogin?.(account.key)}
						>
							{t("qwenConsoleLogin")} — {account.account ?? account.key}
						</button>
					))}
				{!providerDisabled &&
					status?.detail !== undefined &&
					status.detail !== "" && (
						<p style={styles.statusLine}>{status.detail}</p>
					)}
				{errorMessage !== undefined && (
					<p style={styles.errorLine}>{errorMessage}</p>
				)}
				{providerDisabled && (
					<SavedAccounts
						accounts={accounts}
						t={t}
						onLogout={(account, display) => {
							props.onLogout(id, account, display, name);
						}}
					/>
				)}
				{!providerDisabled &&
					accounts.map((account) => {
						const usageKey = `${id}:${account.key}`;
						return (
							<AccountRow
								key={account.key}
								providerId={id}
								account={account}
								visibleModels={status?.visibleModels}
								usage={usages[usageKey]}
								usageError={usageErrors[usageKey]}
								usageLoading={usageLoading[usageKey] === true}
								quotaMode={quotaMode}
								quotaNow={quotaNow}
								resetBusy={resetBusy}
								resetAccount={resetAccount}
								resetMessage={resetMessage}
								t={t}
								onSetDefault={() => {
									props.onSetDefault(id, account.key);
								}}
								onLogout={(display) => {
									props.onLogout(id, account.key, display, name);
								}}
								onRevokeGoogleGrant={
									id === "google-ai-ultra" && props.onRevokeGoogleGrant !== undefined
										? (display) => props.onRevokeGoogleGrant?.(account.key, display)
										: undefined
								}
								onRefreshUsage={() => {
									props.onRefreshUsage(id, account.key);
								}}
								onPrepareReset={() => {
									props.onPrepareReset(account.key);
								}}
							/>
						);
					})}
				{busy && deviceCode !== undefined && (
					<DeviceCodeCard
						deviceCode={deviceCode}
						copied={copiedCode === id}
						t={t}
						onCopy={() => {
							props.onCopyCode(id, deviceCode.userCode);
						}}
					/>
				)}
				{busy && deviceCode === undefined && (
					<ManualLogin
						value={manualDraft}
						t={t}
						onChange={(value) => props.onManualChange(id, value)}
						onSubmit={() => {
							props.onManualSubmit(id);
						}}
					/>
				)}
			</fieldset>
		</div>
	);
}

/**
 * サブスクリプション設定
 *
 * プロバイダーごとにカードを表示し、OAuth の
 * ログイン・ログアウトには Node 側の `/subscriptions-auth` RPC チャネルを使う
 * ログイン状態はサーバー側で保持する
 *
 * ページが `status` をポーリングするのは
 * ログインの処理中だけで、待機中はポーリングしない
 *
 * 使用状況のスナップショットは、
 * 接続単位のメモリーキャッシュをバッジと共有して同期する
 *
 * すべての色に `--dsw-alias-*` デザイントークンを使う
 *
 * ui-theme の
 * design-platform.css の値は `body[data-ds-dark-theme]` で切り替わる
 * ユーザーに表示する文言はすべて、ロケールが設定された
 * 'settings.subscriptions' 名前空間の `t` で取得する
 *
 * ボタンと入力欄は
 * ホストの設定画面のスタイルに合わせ、適用範囲を限定した操作状態のスタイルを共用する
 */

import { useId, useState } from "react";
import { ProviderAccountManager } from "../components/accounts/ProviderAccountManager.js";
import { UsageBadgeDisplaySetting } from "../components/badge/UsageBadgeDisplaySetting.js";
import { useQuotaClock } from "../components/common/quota-display.js";
import { AntigravityEnableDialog } from "../components/section/AntigravityEnableDialog.js";
import { ProviderPanel } from "../components/section/ProviderPanel.js";
import { ProviderTabs } from "../components/section/ProviderTabs.js";
import { ProxyCard } from "../components/section/ProxyCard.js";
import { ProxyDialog } from "../components/section/ProxyDialog.js";
import { ResetConfirmDialog } from "../components/section/ResetConfirmDialog.js";
import { useAccountActions } from "../hooks/use-account-actions.js";
import { useAntigravityDialog } from "../hooks/use-antigravity-dialog.js";
import { useProviderUsage } from "../hooks/use-provider-usage.js";
import { useProxySettings } from "../hooks/use-proxy-settings.js";
import {
	createResetActions,
	useResetDialog,
} from "../hooks/use-reset-dialog.js";
import { useSubscriptionStatus } from "../hooks/use-subscription-status.js";
import { sortedSubscriptionProviders } from "../lib/providers.js";
import { dashboardOpener, fallbackTranslate } from "../lib/section-helpers.js";
import { useQuotaDisplayMode } from "../state/usage-badge-preferences.js";
import { providerSettingsCss } from "../styles/provider-settings-styles.js";
import { sectionStyles as styles } from "../styles/section-styles.js";
import type { SubscriptionProvider } from "../types.js";
import type { SubscriptionsSectionProps } from "./section-props.js";

/**
 * サブスクリプション設定ページのコンポーネント
 *
 * @param props - スロットの注入用インターフェース（{@link SubscriptionsSectionInjected}）
 * @returns セクションの本体
 *   RPC インターフェースがなければ案内を表示する
 */
export function SubscriptionsSection(props: SubscriptionsSectionProps) {
	const quotaMode = useQuotaDisplayMode();
	const quotaNow = useQuotaClock();
	const {
		rpc,
		hideUsageHint = false,
		embedded = false,
		close,
		openUsageDashboard,
	} = props;
	const t = props.t ?? fallbackTranslate;
	// Settings → Subscriptions must stay a way into the dashboard once the
	// sidebar launcher is hidden; the shell owns the Settings dialog, so the
	// section closes it after asking the layout service for the page.
	const openDashboard = dashboardOpener(openUsageDashboard, embedded, close);
	const tabIdPrefix = useId();
	const reset = useResetDialog();
	const antigravity = useAntigravityDialog();
	const proxySettings = useProxySettings(rpc, t);
	const { proxy, proxyLoadError, openProxyDialog } = proxySettings;
	const [managedProvider, setManagedProvider] = useState<{
		id: SubscriptionProvider;
		name: string;
	}>();
	const subscription = useSubscriptionStatus(rpc);
	const { statuses, selectedProvider, setSelectedProvider, tabRefs } =
		subscription;
	const sortedProviders = sortedSubscriptionProviders(statuses);
	const activeProvider = selectedProvider ?? sortedProviders[0].id;
	const { usages, usageErrors, usageLoading, loadUsage } = useProviderUsage(
		rpc,
		statuses,
		subscription.mountedRef,
	);
	const { prepareReset, consumeReset } = createResetActions({
		rpc,
		t,
		loadUsage,
		reset,
	});
	const actions = useAccountActions({ rpc, t, subscription, antigravity });
	const { toggleProviderEnabled } = actions;
	const { refresh } = subscription;

	if (rpc === undefined) {
		return <p style={styles.intro}>{t("unavailable")}</p>;
	}

	const providerPanels = sortedProviders.map(({ id, name }) => (
		<ProviderPanel
			key={id}
			id={id}
			name={name}
			status={statuses[id]}
			activeProvider={activeProvider}
			tabIdPrefix={tabIdPrefix}
			errorMessage={subscription.errors[id]}
			deviceCode={subscription.deviceCodes[id]}
			copiedCode={actions.copiedCode}
			manualDraft={actions.manualDrafts[id]}
			usages={usages}
			usageErrors={usageErrors}
			usageLoading={usageLoading}
			quotaMode={quotaMode}
			quotaNow={quotaNow}
			resetBusy={reset.resetBusy}
			resetAccount={reset.resetAccount}
			resetMessage={reset.resetMessage}
			antigravityToggleBusy={antigravity.antigravityToggleBusy}
			t={t}
			onEnable={() => {
				antigravity.setAntigravityAcknowledged(false);
				antigravity.setAntigravityConfirmOpen(true);
			}}
			onLogin={(provider, method) => {
				void actions.login(provider, method);
			}}
			onManage={setManagedProvider}
			onDisable={() => {
				void toggleProviderEnabled("antigravity", false);
			}}
			onCancel={(provider) => {
				void actions.cancel(provider);
			}}
			onLogout={(provider, account, display, providerName) => {
				void actions.logout(provider, account, display, providerName);
			}}
			onSetDefault={(provider, account) => {
				void actions.setDefault(provider, account);
			}}
			onRefreshUsage={(provider, account) => {
				void loadUsage(provider, account, true);
			}}
			onPrepareReset={(account) => {
				void prepareReset(account);
			}}
			onCopyCode={actions.copyDeviceCode}
			onManualChange={(provider, value) =>
				actions.setManualDrafts((prev) => ({ ...prev, [provider]: value }))
			}
			onManualSubmit={(provider) => {
				void actions.submitManual(provider);
			}}
		/>
	));

	const proxyCardNode = (
		<ProxyCard
			embedded={embedded}
			proxy={proxy}
			proxyLoadError={proxyLoadError}
			t={t}
			onConfigure={openProxyDialog}
		/>
	);

	const providerTabsNode = (
		<ProviderTabs
			prefix={tabIdPrefix}
			sortedProviders={sortedProviders}
			statuses={statuses}
			activeProvider={activeProvider}
			t={t}
			onSelect={setSelectedProvider}
			tabRefs={tabRefs}
		/>
	);

	return (
		<div
			className={
				embedded
					? "dsh-subscriptions-settings dsh-subscriptions-settings-embedded"
					: "dsh-subscriptions-settings"
			}
			style={
				embedded
					? { ...styles.section, maxWidth: "none", width: "100%" }
					: styles.section
			}
		>
			<style>{providerSettingsCss}</style>
			<p style={styles.intro}>{t("intro")}</p>
			{!hideUsageHint && (
				<p style={styles.statusLine}>{t("usageSettingsHint")}</p>
			)}
			{embedded ? (
				<>
					<div className="dsh-subscription-provider-area">
						{providerTabsNode}
					</div>
					<div className="dsh-subscriptions-embedded-grid">
						<div className="dsh-subscriptions-embedded-main">
							{providerPanels}
						</div>
						<aside className="dsh-subscriptions-embedded-aside">
							<UsageBadgeDisplaySetting
								t={t}
								onOpenUsageDashboard={openDashboard}
							/>
							{proxyCardNode}
						</aside>
					</div>
				</>
			) : (
				<>
					<div className="dsh-subscription-provider-area">
						{providerTabsNode}
						{providerPanels}
					</div>
					<div style={styles.separator} />
					<UsageBadgeDisplaySetting
						t={t}
						onOpenUsageDashboard={openDashboard}
					/>
					{proxyCardNode}
				</>
			)}
			{managedProvider && (
				<ProviderAccountManager
					provider={managedProvider.id}
					name={managedProvider.name}
					rpc={rpc}
					t={t}
					accountsVersion={JSON.stringify(
						(statuses[managedProvider.id]?.accounts ?? [])
							.map((account) => account.key)
							.sort(),
					)}
					onClose={() => {
						setManagedProvider(undefined);
						void refresh();
					}}
				/>
			)}
			<style>
				{
					".subscriptions-reset-dialog::backdrop { background: var(--dsw-alias-bg-mask-1, #0006); backdrop-filter: var(--dsw-mask-blur, none); }"
				}
			</style>
			<ResetConfirmDialog
				dialogRef={reset.resetDialogRef}
				confirmation={reset.resetConfirmation}
				accountLabel={
					statuses.codex?.accounts.find(
						(a) => a.key === reset.resetConfirmation?.account,
					)?.account
				}
				acknowledged={reset.resetAcknowledged}
				busy={reset.resetBusy}
				t={t}
				onAcknowledge={reset.setResetAcknowledged}
				onDismiss={() => reset.setResetConfirmation(undefined)}
				onConfirm={() => {
					void consumeReset();
				}}
			/>
			<AntigravityEnableDialog
				dialogRef={antigravity.antigravityDialogRef}
				open={antigravity.antigravityConfirmOpen}
				acknowledged={antigravity.antigravityAcknowledged}
				busy={antigravity.antigravityToggleBusy}
				t={t}
				onAcknowledge={antigravity.setAntigravityAcknowledged}
				onDismiss={() => antigravity.setAntigravityConfirmOpen(false)}
				onConfirm={() => {
					void toggleProviderEnabled("antigravity", true);
				}}
			/>
			{proxySettings.proxyOpen && (
				<ProxyDialog settings={proxySettings} t={t} />
			)}
		</div>
	);
}

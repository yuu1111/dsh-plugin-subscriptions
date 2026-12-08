/**
 * Subscriptions settings section: one card per subscription provider with an
 * OAuth login/logout flow driven by the node half's `/subscriptions-auth` RPC
 * channel. Login state lives server-side; the page polls `status` only while
 * a login attempt is busy, so an idle page never polls. Usage snapshots also synchronize
 * through a connection-local memory cache shared with the badge.
 *
 * Every color resolves through a `--dsw-alias-*` design token (the ui-theme
 * design-platform.css values flip under `body[data-ds-dark-theme]`), and
 * every user-visible string goes through the locale-bound `t` of the
 * 'settings.subscriptions' namespace. Buttons and inputs take the
 * native settings vocabulary with shared, scoped control states.
 */

import {
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { ProviderAccountManager } from "../components/accounts/ProviderAccountManager.js";
import { UsageBadgeDisplaySetting } from "../components/badge/UsageBadgeDisplaySetting.js";
import { useQuotaClock } from "../components/common/quota-display.js";
import { SubscriptionTabs } from "../components/common/SubscriptionTabs.js";
import { AccountRow, SavedAccounts } from "../components/section/AccountRow.js";
import { AntigravityEnableDialog } from "../components/section/AntigravityEnableDialog.js";
import {
	DeviceCodeCard,
	ManualLogin,
} from "../components/section/LoginCards.js";
import { ProviderActions } from "../components/section/ProviderActions.js";
import { ProxyDialog } from "../components/section/ProxyDialog.js";
import {
	type ResetConfirmation,
	ResetConfirmDialog,
} from "../components/section/ResetConfirmDialog.js";
import {
	AntigravityRiskNotice,
	ClientVersionTag,
} from "../components/section/StatusNotices.js";
import { useModalDialog } from "../hooks/use-modal-dialog.js";
import { useProxySettings } from "../hooks/use-proxy-settings.js";
import {
	isProviderDisabled,
	PROVIDERS,
	sortedSubscriptionProviders,
} from "../lib/providers.js";
import { POLL_INTERVAL_MS } from "../lib/section-constants.js";
import {
	captureProviderFocus,
	dashboardOpener,
	deviceCodeOf,
	dotColor,
	dropStale,
	fallbackTranslate,
	markProviderBusy,
	messageOf,
	proxyStatusText,
	restoreProviderFocus,
	settledProviders,
	statusText,
	withoutDeviceCode,
} from "../lib/section-helpers.js";
import {
	callSubscriptionsAuth,
	SubscriptionsAuthError,
} from "../lib/subscriptions-rpc.js";
import { readUsageCache, subscribeUsage } from "../lib/usage-cache.js";
import { useQuotaDisplayMode } from "../state/usage-badge-preferences.js";
import { providerSettingsCss } from "../styles/provider-settings-styles.js";
import { sectionStyles as styles } from "../styles/section-styles.js";
import type {
	LoginResponse,
	ProviderStatus,
	ProviderUsage,
	StatusResponse,
	SubscriptionProvider,
} from "../types.js";
import type { SubscriptionsSectionProps } from "./section-props.js";

/**
 * The Subscriptions settings page component.
 *
 * @param props - the slot inject face ({@link SubscriptionsSectionInjected}).
 * @returns the section body, or a notice while the RPC face is absent.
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
	const [statuses, setStatuses] = useState<
		Partial<Record<SubscriptionProvider, ProviderStatus>>
	>({});
	// Undefined until a status snapshot arrives or the user chooses a tab.
	const [selectedProvider, setSelectedProvider] =
		useState<SubscriptionProvider>();
	const tabIdPrefix = useId();
	const tabRefs = useRef<
		Partial<Record<SubscriptionProvider, HTMLButtonElement>>
	>({});
	const focusToRestore = useRef<{
		element: HTMLElement;
		provider: SubscriptionProvider;
	} | null>(null);
	useLayoutEffect(() => {
		const previous = focusToRestore.current;
		focusToRestore.current = null;
		restoreProviderFocus(previous, tabRefs.current);
	}, []);
	const sortedProviders = sortedSubscriptionProviders(statuses);
	const activeProvider = selectedProvider ?? sortedProviders[0].id;
	const [errors, setErrors] = useState<
		Partial<Record<SubscriptionProvider, string>>
	>({});
	const [manualDrafts, setManualDrafts] = useState<
		Record<SubscriptionProvider, string>
	>({
		codex: "",
		claude: "",
		grok: "",
		copilot: "",
		antigravity: "",
	});
	// Pending device-flow codes (copilot), shown while the attempt polls.
	const [deviceCodes, setDeviceCodes] = useState<
		Partial<
			Record<
				SubscriptionProvider,
				{ userCode: string; verificationUrl: string }
			>
		>
	>({});
	const [copiedCode, setCopiedCode] = useState<
		SubscriptionProvider | undefined
	>(undefined);
	// Usage snapshots keyed `${provider}:${accountKey}` — every account tracks its own windows.
	const [usages, setUsages] = useState<Record<string, ProviderUsage>>({});
	const [usageErrors, setUsageErrors] = useState<Record<string, string>>({});
	const [usageLoading, setUsageLoading] = useState<Record<string, boolean>>({});
	const [resetConfirmation, setResetConfirmation] =
		useState<ResetConfirmation>();
	const [resetBusy, setResetBusy] = useState(false);
	const [resetAcknowledged, setResetAcknowledged] = useState(false);
	const [resetMessage, setResetMessage] = useState("");
	const [resetAccount, setResetAccount] = useState<string>();
	const resetDialogRef = useRef<HTMLDialogElement>(null);
	useModalDialog(resetDialogRef, resetConfirmation !== undefined);
	const [antigravityConfirmOpen, setAntigravityConfirmOpen] = useState(false);
	const [antigravityAcknowledged, setAntigravityAcknowledged] = useState(false);
	const [antigravityToggleBusy, setAntigravityToggleBusy] = useState(false);
	const antigravityDialogRef = useRef<HTMLDialogElement>(null);
	useModalDialog(antigravityDialogRef, antigravityConfirmOpen);
	const resetInflight = useRef(false);
	const mountedRef = useRef(true);
	const pollersRef = useRef(
		new Map<SubscriptionProvider, ReturnType<typeof setInterval>>(),
	);
	/** Accounts with a `usage` call in flight; guards the auto-fetch effect against re-entry. */
	const usageInflightRef = useRef(new Set<string>());
	const proxySettings = useProxySettings(rpc, t);
	const { proxy, proxyLoadError, openProxyDialog } = proxySettings;
	const [managedProvider, setManagedProvider] = useState<{
		id: SubscriptionProvider;
		name: string;
	}>();
	const setProviderError = useCallback(
		(provider: SubscriptionProvider, message: string | undefined): void => {
			if (!mountedRef.current) {
				return;
			}
			setErrors((prev) => {
				const next = { ...prev };
				if (message === undefined) {
					delete next[provider];
				} else {
					next[provider] = message;
				}
				return next;
			});
		},
		[],
	);

	const stopPolling = useCallback((provider: SubscriptionProvider): void => {
		const poller = pollersRef.current.get(provider);
		if (poller !== undefined) {
			clearInterval(poller);
			pollersRef.current.delete(provider);
		}
	}, []);

	/** Refetch every provider's status; stop a provider's poller once its attempt settles. */
	const refresh = useCallback(async (): Promise<void> => {
		if (rpc === undefined) {
			return;
		}
		let response: StatusResponse;
		try {
			response = await callSubscriptionsAuth<StatusResponse>(rpc, "status", {});
		} catch (error) {
			// A failed poll must not kill the page; busy providers keep polling and
			// the action paths report their own errors. But staying silent turns a
			// persistent failure into an endless "Checking…" — show it instead.
			const message = messageOf(error);
			for (const { id } of PROVIDERS) {
				setProviderError(id, message);
			}
			return;
		}
		if (!mountedRef.current) {
			return;
		}
		focusToRestore.current = captureProviderFocus();
		setStatuses(response.providers);
		setSelectedProvider(
			(current) =>
				current ?? sortedSubscriptionProviders(response.providers)[0].id,
		);
		// The poll recovered: drop any error line a previous failed poll left.
		for (const { id } of PROVIDERS) {
			setProviderError(id, undefined);
		}
		for (const id of settledProviders(response.providers)) {
			stopPolling(id);
			// The attempt settled (success, timeout, or cancel): drop the code card.
			setDeviceCodes((prev) => withoutDeviceCode(prev, id));
		}
	}, [rpc, stopPolling, setProviderError]);

	const startPolling = useCallback(
		(provider: SubscriptionProvider): void => {
			if (pollersRef.current.has(provider)) {
				return;
			}
			pollersRef.current.set(
				provider,
				setInterval(() => {
					void refresh();
				}, POLL_INTERVAL_MS),
			);
		},
		[refresh],
	);

	// Initial load; every busy provider (e.g. an attempt started before a page
	// reload) resumes polling. Teardown clears pollers and the mounted guard.
	useEffect(() => {
		mountedRef.current = true;
		void refresh().then(() => {
			if (!mountedRef.current) {
				return;
			}
			setStatuses((current) => {
				for (const { id } of PROVIDERS) {
					if (current[id]?.busy === true) {
						startPolling(id);
					}
				}
				return current;
			});
		});
		return () => {
			mountedRef.current = false;
			for (const poller of pollersRef.current.values()) {
				clearInterval(poller);
			}
			pollersRef.current.clear();
		};
	}, [refresh, startPolling]);

	const loadUsage = useCallback(
		async (
			provider: SubscriptionProvider,
			account: string,
			force = false,
		): Promise<void> => {
			const key = `${provider}:${account}`;
			if (rpc === undefined || usageInflightRef.current.has(key)) {
				return;
			}
			usageInflightRef.current.add(key);
			setUsageLoading((prev) => ({ ...prev, [key]: true }));
			try {
				const usage = await callSubscriptionsAuth<ProviderUsage>(rpc, "usage", {
					provider,
					account,
					...(force ? { force: true } : {}),
				});
				if (!mountedRef.current) {
					return;
				}
				setUsages((prev) => ({ ...prev, [key]: usage }));
				setUsageErrors((prev) => {
					const next = { ...prev };
					delete next[key];
					return next;
				});
			} catch (error) {
				if (mountedRef.current) {
					setUsageErrors((prev) => ({ ...prev, [key]: messageOf(error) }));
				}
			} finally {
				usageInflightRef.current.delete(key);
				if (mountedRef.current) {
					setUsageLoading((prev) => ({ ...prev, [key]: false }));
				}
			}
		},
		[rpc],
	);

	// Synchronize existing telemetry without polling providers or invoking routing.
	useEffect(() => {
		if (!rpc) {
			return;
		}
		const sync = (key: string, usage: ProviderUsage) => {
			const live = PROVIDERS.some(({ id }) =>
				statuses[id]?.accounts.some(
					(account) => `${id}:${account.key}` === key,
				),
			);
			if (!live) {
				return;
			}
			setUsages((previous) => ({ ...previous, [key]: usage }));
			if (!usage.refreshFailed) {
				setUsageErrors((previous) => {
					const next = { ...previous };
					delete next[key];
					return next;
				});
			}
		};
		const focus = () => {
			for (const { id } of PROVIDERS) {
				for (const account of statuses[id]?.accounts ?? []) {
					const key = `${id}:${account.key}`;
					const usage = readUsageCache(rpc, key);
					if (usage) {
						sync(key, usage);
					}
				}
			}
		};
		const unsubscribe = subscribeUsage(rpc, sync);
		focus();
		window.addEventListener("focus", focus);
		return () => {
			unsubscribe();
			window.removeEventListener("focus", focus);
		};
	}, [rpc, statuses]);

	async function prepareReset(account: string): Promise<void> {
		if (!rpc || resetInflight.current) {
			return;
		}
		resetInflight.current = true;
		setResetBusy(true);
		setResetAccount(account);
		setResetConfirmation(undefined);
		setResetMessage("");
		try {
			const result = await callSubscriptionsAuth<
				Omit<NonNullable<typeof resetConfirmation>, "account">
			>(rpc, "prepareReset", { account });
			setResetAcknowledged(false);
			setResetConfirmation({ ...result, account });
		} catch (error) {
			setResetMessage(messageOf(error));
		} finally {
			resetInflight.current = false;
			setResetBusy(false);
		}
	}

	async function consumeReset(): Promise<void> {
		if (
			!rpc ||
			!resetConfirmation ||
			!resetAcknowledged ||
			resetInflight.current
		) {
			return;
		}
		const { account, ticket } = resetConfirmation;
		resetInflight.current = true;
		setResetBusy(true);
		setResetConfirmation(undefined);
		try {
			await callSubscriptionsAuth(rpc, "consumeReset", { account, ticket });
			setResetMessage(t("resetUseSuccess"));
		} catch (error) {
			setResetMessage(messageOf(error));
		} finally {
			await loadUsage("codex", account, true);
			resetInflight.current = false;
			setResetBusy(false);
		}
	}

	// Fetch usage once an account is logged in; drop the snapshots of accounts
	// that vanished so a re-login refetches. A failed lookup does not auto-retry
	// — the per-account Refresh button is the retry path.
	useEffect(() => {
		const live = new Set<string>();
		for (const { id } of PROVIDERS) {
			if (isProviderDisabled(statuses[id])) {
				continue;
			}
			for (const account of statuses[id]?.accounts ?? []) {
				const key = `${id}:${account.key}`;
				live.add(key);
				if (usages[key] === undefined && usageErrors[key] === undefined) {
					void loadUsage(id, account.key);
				}
			}
		}
		setUsages((prev) => dropStale(prev, live));
		setUsageErrors((prev) => dropStale(prev, live));
	}, [statuses, usages, usageErrors, loadUsage]);

	const toggleProviderEnabled = useCallback(
		async (provider: SubscriptionProvider, enabled: boolean): Promise<void> => {
			if (rpc === undefined || antigravityToggleBusy) {
				return;
			}
			setAntigravityToggleBusy(true);
			setProviderError(provider, undefined);
			try {
				await callSubscriptionsAuth<{ ok: true }>(rpc, "setProviderEnabled", {
					provider,
					enabled,
				});
				if (mountedRef.current) {
					setAntigravityConfirmOpen(false);
				}
				await refresh();
			} catch (error) {
				setProviderError(provider, messageOf(error));
			} finally {
				if (mountedRef.current) {
					setAntigravityToggleBusy(false);
				}
			}
		},
		[rpc, antigravityToggleBusy, setProviderError, refresh],
	);

	const login = useCallback(
		async (
			provider: SubscriptionProvider,
			method?: "oauth" | "keychain",
		): Promise<void> => {
			if (rpc === undefined) {
				return;
			}
			setProviderError(provider, undefined);
			try {
				const response = await callSubscriptionsAuth<LoginResponse>(
					rpc,
					"login",
					{
						provider,
						...(method === undefined ? {} : { method }),
					},
				);
				if (
					typeof response.authorizeUrl === "string" &&
					response.authorizeUrl === ""
				) {
					// Instant login (e.g. imported from Claude Code credentials)
					await refresh();
					return;
				}
				if (typeof response.authorizeUrl !== "string") {
					throw new SubscriptionsAuthError(t("loginMissingUrl"));
				}
				if (!mountedRef.current) {
					return;
				}
				setStatuses((prev) => markProviderBusy(prev, provider));
				const deviceCode = deviceCodeOf(response);
				if (deviceCode === undefined) {
					window.open(response.authorizeUrl, "_blank", "noopener");
				} else {
					// Device flow: show the code card instead of opening the page blind —
					// the user copies the code first, then opens the verification page.
					setDeviceCodes((prev) => ({ ...prev, [provider]: deviceCode }));
				}
				startPolling(provider);
			} catch (error) {
				setProviderError(provider, messageOf(error));
			}
		},
		[rpc, t, setProviderError, startPolling, refresh],
	);

	const cancel = useCallback(
		async (provider: SubscriptionProvider): Promise<void> => {
			if (rpc === undefined) {
				return;
			}
			stopPolling(provider);
			try {
				await callSubscriptionsAuth<{ ok: true }>(rpc, "cancel", { provider });
			} catch (error) {
				setProviderError(provider, messageOf(error));
			}
			await refresh();
		},
		[rpc, stopPolling, setProviderError, refresh],
	);

	const submitManual = useCallback(
		async (provider: SubscriptionProvider): Promise<void> => {
			if (rpc === undefined) {
				return;
			}
			const input = manualDrafts[provider].trim();
			if (input === "") {
				return;
			}
			setProviderError(provider, undefined);
			try {
				await callSubscriptionsAuth<{ ok: true }>(rpc, "manual", {
					provider,
					input,
				});
				if (mountedRef.current) {
					setManualDrafts((prev) => ({ ...prev, [provider]: "" }));
				}
			} catch (error) {
				setProviderError(provider, messageOf(error));
			}
			await refresh();
		},
		[rpc, manualDrafts, setProviderError, refresh],
	);

	const logout = useCallback(
		async (
			provider: SubscriptionProvider,
			account: string,
			display: string,
			name: string,
		): Promise<void> => {
			if (rpc === undefined) {
				return;
			}
			if (
				!window.confirm(
					t("logoutAccountConfirm", { provider: name, account: display }),
				)
			) {
				return;
			}
			setProviderError(provider, undefined);
			try {
				await callSubscriptionsAuth<{ ok: true }>(rpc, "logout", {
					provider,
					account,
				});
			} catch (error) {
				setProviderError(provider, messageOf(error));
			}
			await refresh();
		},
		[rpc, t, setProviderError, refresh],
	);

	const setDefault = useCallback(
		async (provider: SubscriptionProvider, account: string): Promise<void> => {
			if (rpc === undefined) {
				return;
			}
			setProviderError(provider, undefined);
			try {
				await callSubscriptionsAuth<{ ok: true }>(rpc, "setDefault", {
					provider,
					account,
				});
			} catch (error) {
				setProviderError(provider, messageOf(error));
			}
			await refresh();
		},
		[rpc, setProviderError, refresh],
	);

	const copyDeviceCode = useCallback(
		(provider: SubscriptionProvider, userCode: string): void => {
			void navigator.clipboard
				?.writeText(userCode)
				.then(() => {
					if (!mountedRef.current) {
						return;
					}
					setCopiedCode(provider);
					setTimeout(() => {
						if (mountedRef.current) {
							setCopiedCode((current) =>
								current === provider ? undefined : current,
							);
						}
					}, 1500);
				})
				.catch(() => undefined);
		},
		[],
	);

	if (rpc === undefined) {
		return <p style={styles.intro}>{t("unavailable")}</p>;
	}

	const providerPanels = sortedProviders.map(({ id, name }) => {
		const status = statuses[id];
		const providerDisabled = isProviderDisabled(status);
		const busy = !providerDisabled && status?.busy === true;
		const deviceCode = deviceCodes[id];
		const accounts = status?.accounts ?? [];
		return (
			<div
				key={id}
				role="tabpanel"
				data-subscription-provider={id}
				id={`${tabIdPrefix}-panel-${id}`}
				aria-labelledby={`${tabIdPrefix}-tab-${id}`}
				hidden={activeProvider !== id}
			>
				<div className="dsh-subscription-settings-card" style={styles.card}>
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
							<p style={styles.statusLine}>{statusText(t, status)}</p>
						</div>
						<ProviderActions
							id={id}
							providerDisabled={providerDisabled}
							busy={busy}
							accountCount={accounts.length}
							toggleBusy={antigravityToggleBusy}
							t={t}
							onEnable={() => {
								setAntigravityAcknowledged(false);
								setAntigravityConfirmOpen(true);
							}}
							onLogin={(method) => {
								void login(id, method);
							}}
							onManage={() => setManagedProvider({ id, name })}
							onDisable={() => {
								void toggleProviderEnabled("antigravity", false);
							}}
							onCancel={() => {
								void cancel(id);
							}}
						/>
					</div>
					{id === "antigravity" && <AntigravityRiskNotice t={t} />}
					{!providerDisabled &&
						status?.detail !== undefined &&
						status.detail !== "" && (
							<p style={styles.statusLine}>{status.detail}</p>
						)}
					{errors[id] !== undefined && (
						<p style={styles.errorLine}>{errors[id]}</p>
					)}
					{providerDisabled && (
						<SavedAccounts
							accounts={accounts}
							t={t}
							onLogout={(account, display) => {
								void logout(id, account, display, name);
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
										void setDefault(id, account.key);
									}}
									onLogout={(display) => {
										void logout(id, account.key, display, name);
									}}
									onRefreshUsage={() => {
										void loadUsage(id, account.key, true);
									}}
									onPrepareReset={() => {
										void prepareReset(account.key);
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
								copyDeviceCode(id, deviceCode.userCode);
							}}
						/>
					)}
					{busy && deviceCode === undefined && (
						<ManualLogin
							value={manualDrafts[id]}
							t={t}
							onChange={(value) =>
								setManualDrafts((prev) => ({ ...prev, [id]: value }))
							}
							onSubmit={() => {
								void submitManual(id);
							}}
						/>
					)}
				</div>
			</div>
		);
	});

	const proxyCardNode = (
		<div
			className={embedded ? "dsh-subscription-settings-card" : undefined}
			style={
				embedded
					? { ...styles.card, padding: "14px 16px", gap: 8 }
					: styles.proxyCard
			}
		>
			<div style={styles.cardHeader}>
				<span
					style={{
						...styles.dot,
						background:
							proxy?.enabled === true
								? "var(--dsw-alias-state-success-primary)"
								: "var(--dsw-alias-label-dimmed)",
					}}
				/>
				<span style={styles.name}>{t("proxyTitle")}</span>
				<button
					type="button"
					style={{ marginLeft: "auto", flexShrink: 0 }}
					onClick={openProxyDialog}
				>
					{t("proxyConfigure")}
				</button>
			</div>
			<p style={styles.statusLine}>
				{proxyStatusText(t, proxy, proxyLoadError)}
			</p>
		</div>
	);

	const providerTabsNode = (
		<SubscriptionTabs
			prefix={tabIdPrefix}
			label={t("providerTabs")}
			active={activeProvider}
			scrollLeftLabel={t("scrollProvidersLeft")}
			scrollRightLabel={t("scrollProvidersRight")}
			onSelect={setSelectedProvider}
			tabRefs={tabRefs}
			tabs={sortedProviders.map(({ id, name }) => {
				const status = statuses[id];
				const displayName = status?.displayName || name;
				return {
					key: id,
					id,
					label: displayName,
					provider: id,
					ariaLabel: `${displayName} — ${statusText(t, status)}`,
					content: (
						<>
							<span
								aria-hidden="true"
								style={{ ...styles.dot, background: dotColor(status) }}
							/>
							{displayName}
						</>
					),
				};
			})}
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
				dialogRef={resetDialogRef}
				confirmation={resetConfirmation}
				accountLabel={
					statuses.codex?.accounts.find(
						(a) => a.key === resetConfirmation?.account,
					)?.account
				}
				acknowledged={resetAcknowledged}
				busy={resetBusy}
				t={t}
				onAcknowledge={setResetAcknowledged}
				onDismiss={() => setResetConfirmation(undefined)}
				onConfirm={() => {
					void consumeReset();
				}}
			/>
			<AntigravityEnableDialog
				dialogRef={antigravityDialogRef}
				open={antigravityConfirmOpen}
				acknowledged={antigravityAcknowledged}
				busy={antigravityToggleBusy}
				t={t}
				onAcknowledge={setAntigravityAcknowledged}
				onDismiss={() => setAntigravityConfirmOpen(false)}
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

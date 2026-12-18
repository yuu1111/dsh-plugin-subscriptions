import type { ConnectionHandle } from "@deepseek-ai/dsh-api-remotes/client";
import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import {
	PROVIDERS,
	sortedSubscriptionProviders,
} from "../lib/section/providers.js";
import { POLL_INTERVAL_MS } from "../lib/section/section-constants.js";
import {
	captureProviderFocus,
	messageOf,
	restoreProviderFocus,
	settledProviders,
	withoutDeviceCode,
} from "../lib/section/section-helpers.js";
import { callSubscriptionsAuth } from "../lib/subscriptions-rpc.js";
import type {
	ProviderStatus,
	StatusResponse,
	SubscriptionProvider,
} from "../types.js";

const statusPreviews = new WeakMap<
	ConnectionHandle["rpc"],
	StatusResponse["providers"]
>();

/**
 * プロバイダーごとの状態・エラー・デバイスコードと、status の取得およびポーリングを扱う
 *
 * @param rpc - ロジカル RPC 呼び出し関数(RPC 面が無い間は undefined)
 * @returns 状態、タブの参照、取得とポーリングの関数
 */
export function useSubscriptionStatus(
	rpc: ConnectionHandle["rpc"] | undefined,
) {
	const [statuses, setStatuses] = useState<
		Partial<Record<SubscriptionProvider, ProviderStatus>>
	>({});
	const [statusReady, setStatusReady] = useState(false);
	const [googleOAuthSettings, setGoogleOAuthSettings] = useState(false);
	const [selectedProvider, setSelectedProvider] =
		useState<SubscriptionProvider>();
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
	const [errors, setErrors] = useState<
		Partial<Record<SubscriptionProvider, string>>
	>({});
	const [deviceCodes, setDeviceCodes] = useState<
		Partial<
			Record<
				SubscriptionProvider,
				{ userCode: string; verificationUrl: string }
			>
		>
	>({});
	const mountedRef = useRef(true);
	const [poolCooldown, setConfirmedCooldown] = useState<boolean>();
	const [cooldownSaving, setCooldownSaving] = useState(false);
	const [cooldownSaveFailed, setCooldownSaveFailed] = useState(false);
	const cooldownSavingRef = useRef(false);
	const cooldownVersion = useRef(0);
	const lastCooldownRefresh = useRef(0);
	const refreshVersion = useRef(0);
	const confirmStatusCooldown = useCallback(
		(version: number, writeVersion: number, value: boolean | undefined) => {
			if (
				cooldownSavingRef.current ||
				writeVersion !== cooldownVersion.current ||
				version <= lastCooldownRefresh.current
			) {
				return;
			}
			lastCooldownRefresh.current = version;
			setConfirmedCooldown(typeof value === "boolean" ? value : undefined);
		},
		[],
	);
	const pollersRef = useRef(
		new Map<SubscriptionProvider, ReturnType<typeof setInterval>>(),
	);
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

	const reportStatusFailure = useCallback(
		(rpc: ConnectionHandle["rpc"], error: unknown): void => {
			if (!mountedRef.current) {
				return;
			}
			statusPreviews.delete(rpc);
			for (const { id } of PROVIDERS) {
				setProviderError(id, messageOf(error));
			}
		},
		[setProviderError],
	);

	const refresh = useCallback(async (): Promise<void> => {
		if (rpc === undefined) {
			return;
		}
		let response: StatusResponse;
		const version = ++refreshVersion.current;
		const writeVersion = cooldownSavingRef.current
			? -1
			: cooldownVersion.current;
		try {
			response = await callSubscriptionsAuth<StatusResponse>(rpc, "status", {});
		} catch (error) {
			reportStatusFailure(rpc, error);
			return;
		}
		if (!mountedRef.current) {
			return;
		}
		focusToRestore.current = captureProviderFocus();
		statusPreviews.set(rpc, response.providers);
		setStatuses(response.providers);
		setGoogleOAuthSettings(response.googleOAuthSettings === true);
		confirmStatusCooldown(version, writeVersion, response.poolCooldown);
		setStatusReady(true);
		setSelectedProvider(
			(current) =>
				current ?? sortedSubscriptionProviders(response.providers)[0].id,
		);
		for (const { id } of PROVIDERS) {
			setProviderError(id, undefined);
		}
		for (const id of settledProviders(response.providers)) {
			stopPolling(id);
			setDeviceCodes((prev) => withoutDeviceCode(prev, id));
		}
	}, [
		rpc,
		stopPolling,
		setProviderError,
		confirmStatusCooldown,
		reportStatusFailure,
	]);

	async function savePoolCooldown(enabled: boolean): Promise<void> {
		if (
			rpc === undefined ||
			poolCooldown === undefined ||
			cooldownSavingRef.current
		) {
			return;
		}
		cooldownSavingRef.current = true;
		cooldownVersion.current += 1;
		setCooldownSaving(true);
		setCooldownSaveFailed(false);
		try {
			const response = await callSubscriptionsAuth<{ cooldown: boolean }>(
				rpc,
				"setPoolCooldown",
				{ enabled },
			);
			if (response.cooldown !== enabled) {
				throw new Error("invalid cooldown save response");
			}
			if (mountedRef.current) {
				setConfirmedCooldown(response.cooldown);
			}
		} catch {
			if (mountedRef.current) {
				setCooldownSaveFailed(true);
			}
		} finally {
			cooldownSavingRef.current = false;
			if (mountedRef.current) {
				setCooldownSaving(false);
			}
		}
	}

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

	return {
		statuses,
		statusReady,
		googleOAuthSettings,
		poolCooldown,
		cooldownSaving,
		cooldownSaveFailed,
		savePoolCooldown,
		preview:
			statusReady || rpc === undefined ? undefined : statusPreviews.get(rpc),
		setStatuses,
		selectedProvider,
		setSelectedProvider,
		tabRefs,
		errors,
		deviceCodes,
		setDeviceCodes,
		mountedRef,
		setProviderError,
		stopPolling,
		refresh,
		startPolling,
	};
}

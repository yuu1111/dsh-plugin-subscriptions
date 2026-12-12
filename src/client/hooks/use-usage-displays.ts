import type { ConnectionHandle } from "@deepseek-ai/dsh-api-remotes/client";
import { useCallback, useEffect, useRef, useState } from "react";
import {
	DISPLAY_NAME_CHANGED,
	type DisplayNameChange,
} from "../lib/accounts/display-name-events.js";
import { PROVIDER_NAMES } from "../lib/badge/usage-badge-display.js";
import { handlePollFailure, pollUsage } from "../lib/badge/usage-badge-poll.js";
import type {
	ProviderUsageDisplay,
	StatusResponse,
} from "../lib/badge/usage-badge-types.js";
import { subscribeUsage } from "../lib/usage/usage-cache.js";
import type { UsageBadgeMode } from "../state/usage-badge-preferences.js";
import type { ProviderUsage, SubscriptionProvider } from "../types.js";

const USAGE_POLL_INTERVAL_MS = 15 * 60_000;

/**
 * 全アカウントの使用状況を定期取得し、表示と再取得関数を返す
 *
 * @param rpc - 接続の RPC
 * @param displayMode - バッジの表示モード
 * @returns プロバイダーごとの表示と再取得関数
 */
export function useUsageDisplays(
	rpc: ConnectionHandle["rpc"] | undefined,
	displayMode: UsageBadgeMode,
): {
	displays: ProviderUsageDisplay[];
	refresh: (cacheOnly?: boolean) => Promise<void>;
} {
	const [displays, setDisplays] = useState<ProviderUsageDisplay[]>([]);
	const inflightRef = useRef(false);
	const cacheSyncRequested = useRef(false);
	const mountedRef = useRef(true);
	const lastKnownRef = useRef(new Map<string, ProviderUsage>());
	const failedAccountsRef = useRef(new Set<string>());
	const namesRevision = useRef(0);
	const recentNames = useRef(
		new Map<SubscriptionProvider, { revision: number; name: string }>(),
	);

	const statusRef = useRef<StatusResponse | undefined>(undefined);
	const refresh = useCallback(
		async (cacheOnly = false): Promise<void> => {
			if (rpc === undefined) {
				return;
			}
			if (inflightRef.current) {
				if (cacheOnly) {
					cacheSyncRequested.current = true;
				}
				return;
			}
			inflightRef.current = true;
			const revision = namesRevision.current;
			try {
				await pollUsage({
					rpc,
					cacheOnly,
					revision,
					statusRef,
					lastKnown: lastKnownRef.current,
					failedAccounts: failedAccountsRef.current,
					recentNames: recentNames.current,
					isMounted: () => mountedRef.current,
					setDisplays,
				});
			} catch {
				handlePollFailure(
					rpc,
					lastKnownRef.current.keys(),
					mountedRef.current,
					setDisplays,
				);
			} finally {
				inflightRef.current = false;
				if (cacheSyncRequested.current && mountedRef.current) {
					cacheSyncRequested.current = false;
					queueMicrotask(() => {
						void refresh(true);
					});
				}
			}
		},
		[rpc],
	);

	useEffect(() => {
		if (!rpc || displayMode === "hidden") {
			return;
		}
		const sync = () => {
			void refresh(true);
		};
		const unsubscribe = subscribeUsage(rpc, sync);
		window.addEventListener("focus", sync);
		return () => {
			unsubscribe();
			window.removeEventListener("focus", sync);
		};
	}, [rpc, displayMode, refresh]);

	useEffect(() => {
		const update = (event: Event) => {
			const { provider, displayName } = (
				event as CustomEvent<DisplayNameChange>
			).detail;
			recentNames.current.set(provider, {
				revision: ++namesRevision.current,
				name: displayName || PROVIDER_NAMES[provider],
			});
			setDisplays((current) =>
				current.map((row) =>
					row.provider === provider
						? { ...row, name: displayName || PROVIDER_NAMES[provider] }
						: row,
				),
			);
		};
		window.addEventListener(DISPLAY_NAME_CHANGED, update);
		return () => {
			window.removeEventListener(DISPLAY_NAME_CHANGED, update);
		};
	}, []);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	useEffect(() => {
		if (displayMode === "hidden") {
			return;
		}
		void refresh();
		const timer = setInterval(() => {
			void refresh();
		}, USAGE_POLL_INTERVAL_MS);
		return () => {
			clearInterval(timer);
		};
	}, [refresh, displayMode]);
	return { displays, refresh };
}

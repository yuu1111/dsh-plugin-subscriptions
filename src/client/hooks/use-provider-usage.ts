import type { ConnectionHandle } from "@deepseek-ai/dsh-api-remotes/client";
import type { RefObject } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { isProviderDisabled, PROVIDERS } from "../lib/providers.js";
import { dropStale, messageOf } from "../lib/section-helpers.js";
import { callSubscriptionsAuth } from "../lib/subscriptions-rpc.js";
import { readUsageCache, subscribeUsage } from "../lib/usage-cache.js";
import type {
	ProviderStatus,
	ProviderUsage,
	SubscriptionProvider,
} from "../types.js";

/**
 * アカウントごとの使用量スナップショットの取得、キャッシュとの同期、自動取得を扱う
 *
 * @param rpc - ロジカル RPC 呼び出し関数(RPC 面が無い間は undefined)
 * @param statuses - プロバイダーごとの最新の状態
 * @param mountedRef - コンポーネントがマウント中かを示す参照
 * @returns 使用量・エラー・読み込み中の各マップと取得関数
 */
export function useProviderUsage(
	rpc: ConnectionHandle["rpc"] | undefined,
	statuses: Partial<Record<SubscriptionProvider, ProviderStatus>>,
	mountedRef: RefObject<boolean>,
) {
	// Usage snapshots keyed `${provider}:${accountKey}` — every account tracks its own windows.
	const [usages, setUsages] = useState<Record<string, ProviderUsage>>({});
	const [usageErrors, setUsageErrors] = useState<Record<string, string>>({});
	const [usageLoading, setUsageLoading] = useState<Record<string, boolean>>({});
	/** Accounts with a `usage` call in flight; guards the auto-fetch effect against re-entry. */
	const usageInflightRef = useRef(new Set<string>());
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
		[rpc, mountedRef],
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

	return { usages, usageErrors, usageLoading, loadUsage };
}

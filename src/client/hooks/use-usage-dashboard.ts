import type { ConnectionHandle } from "@deepseek-ai/dsh-api-remotes/client";
import { useEffect, useReducer, useRef, useState } from "react";
import type { UsageDashboardResponse } from "../../usage/dashboard/dashboard-types.js";
import type { ClearResult } from "../../usage/service.js";
import { callSubscriptionsAuth } from "../lib/subscriptions-rpc.js";
import {
	CLEAR_CONFIRM_OPEN,
	type ClearConfirmState,
	clearConfirmReducer,
	initialUsageDashboardState,
	type ProviderFilter,
	usageDashboardReducer,
} from "../state/usage-dashboard-state.js";

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * 使用量ダッシュボードの取得・更新・履歴消去の状態を管理する
 *
 * @param rpc - 注入された RPC 接続
 * @param refreshKey - 変化するとバックグラウンド更新を起こす値
 * @returns 表示状態と消去操作
 */
export function useUsageDashboard(
	rpc: ConnectionHandle["rpc"] | undefined,
	refreshKey: number,
) {
	const [state, dispatch] = useReducer(
		usageDashboardReducer,
		undefined,
		initialUsageDashboardState,
	);
	const [clearTarget, setClearTarget] = useState<ProviderFilter | undefined>(
		undefined,
	);
	const [clearConfirm, setClearConfirm] = useState<
		ClearConfirmState | undefined
	>(undefined);
	const aliveRef = useRef(true);
	const lastRefreshKey = useRef(refreshKey);

	useEffect(() => {
		aliveRef.current = true;
		return () => {
			aliveRef.current = false;
		};
	}, []);

	useEffect(() => {
		if (refreshKey !== lastRefreshKey.current) {
			lastRefreshKey.current = refreshKey;
			dispatch({ type: "refresh" });
		}
	}, [refreshKey]);

	useEffect(() => {
		if (rpc === undefined) {
			return;
		}
		let active = true;
		void callSubscriptionsAuth<UsageDashboardResponse>(rpc, "usageDashboard", {
			provider: state.request.provider,
			account: state.request.account,
			range: state.request.range,
		})
			.then((response) => {
				if (active) {
					dispatch({ type: "loaded", response });
				}
			})
			.catch((error) => {
				if (active) {
					dispatch({ type: "failed", message: messageOf(error) });
				}
			});
		return () => {
			active = false;
		};
	}, [rpc, state.request.provider, state.request.account, state.request.range]);

	async function runClear(): Promise<void> {
		if (
			rpc === undefined ||
			clearTarget === undefined ||
			clearConfirm?.phase === "clearing"
		) {
			return;
		}
		setClearConfirm(
			clearConfirmReducer(clearConfirm ?? CLEAR_CONFIRM_OPEN, {
				type: "confirm",
			}),
		);
		try {
			const result = await callSubscriptionsAuth<ClearResult>(
				rpc,
				"clearUsageHistory",
				{
					provider: clearTarget,
					confirm: true,
				},
			);
			if (!aliveRef.current) {
				return;
			}
			setClearConfirm(undefined);
			setClearTarget(undefined);
			dispatch({ type: "cleared", clearErrors: result.errors });
		} catch (error) {
			if (!aliveRef.current) {
				return;
			}
			setClearConfirm((current) =>
				clearConfirmReducer(current ?? CLEAR_CONFIRM_OPEN, {
					type: "failed",
					message: messageOf(error),
				}),
			);
			dispatch({ type: "refresh" });
		}
	}

	return {
		state,
		dispatch,
		clearTarget,
		setClearTarget,
		clearConfirm,
		setClearConfirm,
		runClear,
	};
}

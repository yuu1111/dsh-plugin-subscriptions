import type { ConnectionHandle } from "@deepseek-ai/dsh-api-remotes/client";
import { useCallback, useState } from "react";
import type { SectionTranslate } from "../components/section/translate.js";
import {
	deviceCodeOf,
	markProviderBusy,
	messageOf,
} from "../lib/section/section-helpers.js";
import {
	callSubscriptionsAuth,
	SubscriptionsAuthError,
} from "../lib/subscriptions-rpc.js";
import type { LoginResponse, SubscriptionProvider } from "../types.js";
import type { useAntigravityDialog } from "./use-antigravity-dialog.js";
import type { useSubscriptionStatus } from "./use-subscription-status.js";

/**
 * ログイン・キャンセル・手動入力・ログアウト・既定設定・プロバイダー切替・コードのコピーの操作を扱う
 *
 * @param options - RPC・翻訳・状態フックの戻り値・Antigravity ダイアログの戻り値
 * @returns 手動入力の下書き、コピー済み表示、各操作の関数
 */
export function useAccountActions(options: {
	rpc: ConnectionHandle["rpc"] | undefined;
	t: SectionTranslate;
	subscription: ReturnType<typeof useSubscriptionStatus>;
	antigravity: ReturnType<typeof useAntigravityDialog>;
}) {
	const { rpc, t, subscription, antigravity } = options;
	const {
		setStatuses,
		setDeviceCodes,
		mountedRef,
		setProviderError,
		stopPolling,
		refresh,
		startPolling,
	} = subscription;
	const { antigravityToggleBusy, setAntigravityToggleBusy } = antigravity;
	const { setAntigravityConfirmOpen } = antigravity;
	const [manualDrafts, setManualDrafts] = useState<
		Record<SubscriptionProvider, string>
	>({
		codex: "",
		claude: "",
		grok: "",
		copilot: "",
		antigravity: "",
		kimi: "",
		glm: "",
		qwen: "",
		"google-ai-ultra": "",
	});
	const [copiedCode, setCopiedCode] = useState<
		SubscriptionProvider | undefined
	>(undefined);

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
		[
			rpc,
			antigravityToggleBusy,
			setAntigravityToggleBusy,
			setAntigravityConfirmOpen,
			mountedRef,
			setProviderError,
			refresh,
		],
	);

	const login = useCallback(
		async (
			provider: SubscriptionProvider,
			method?: "oauth" | "keychain",
			input?: string,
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
						...(input === undefined ? {} : { input }),
					},
				);
				if (
					typeof response.authorizeUrl === "string" &&
					response.authorizeUrl === ""
				) {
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
					setDeviceCodes((prev) => ({ ...prev, [provider]: deviceCode }));
				}
				startPolling(provider);
			} catch (error) {
				setProviderError(provider, messageOf(error));
			}
		},
		[
			rpc,
			t,
			setProviderError,
			startPolling,
			refresh,
			mountedRef,
			setStatuses,
			setDeviceCodes,
		],
	);

	const qwenConsoleLogin = useCallback(
		async (account: string): Promise<void> => {
			if (rpc === undefined) {
				return;
			}
			setProviderError("qwen", undefined);
			try {
				const response = await callSubscriptionsAuth<LoginResponse>(
					rpc,
					"qwenConsoleLogin",
					{ account },
				);
				if (!mountedRef.current) {
					return;
				}
				window.open(response.authorizeUrl, "_blank", "noopener");
				setStatuses((prev) => markProviderBusy(prev, "qwen"));
				startPolling("qwen");
			} catch (error) {
				setProviderError("qwen", messageOf(error));
			}
		},
		[rpc, setProviderError, mountedRef, setStatuses, startPolling],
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
		[rpc, manualDrafts, setProviderError, refresh, mountedRef],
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

	const revokeGoogleGrant = useCallback(
		async (account: string, display: string): Promise<void> => {
			if (
				!rpc ||
				!window.confirm(t("revokeGoogleGrantConfirm", { account: display }))
			) {
				return;
			}
			const provider = "google-ai-ultra";
			setProviderError(provider, undefined);
			try {
				await callSubscriptionsAuth<{ ok: true }>(rpc, "revokeGoogleGrant", {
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
		[mountedRef],
	);

	return {
		manualDrafts,
		setManualDrafts,
		copiedCode,
		toggleProviderEnabled,
		login,
		qwenConsoleLogin,
		cancel,
		submitManual,
		logout,
		revokeGoogleGrant,
		setDefault,
		copyDeviceCode,
	};
}

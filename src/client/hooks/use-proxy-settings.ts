import type { ConnectionHandle } from "@deepseek-ai/dsh-api-remotes/client";
import { useCallback, useEffect, useState } from "react";
import type { SectionTranslate } from "../components/section/translate.js";
import {
	messageOf,
	proxyPasswordField,
} from "../lib/section/section-helpers.js";
import { callSubscriptionsAuth } from "../lib/subscriptions-rpc.js";
import type { ProxyConfigView, ProxyTestResult } from "../types.js";

type ProxySummary = Pick<ProxyConfigView, "enabled" | "url" | "error">;
const proxyPreviews = new WeakMap<ConnectionHandle["rpc"], ProxySummary>();

function rememberProxy(
	rpc: ConnectionHandle["rpc"],
	view: ProxyConfigView,
): void {
	const { enabled, url, error } = view;
	proxyPreviews.set(rpc, {
		enabled,
		url,
		...(error === undefined ? {} : { error }),
	});
}

/**
 * プロキシ設定の状態を管理する（読み込み済みの設定、ダイアログの下書き、保存・接続テストの操作を持つ）
 *
 * @param rpc - 論理 RPC の呼び出し関数（face がない間は undefined）
 * @param t - セクション用の翻訳関数
 * @returns プロキシカードとダイアログの描画に使う状態とハンドラー
 */
export function useProxySettings(
	rpc: ConnectionHandle["rpc"] | undefined,
	t: SectionTranslate,
) {
	const [proxy, setProxy] = useState<ProxyConfigView | undefined>(undefined);
	const [proxyLoadError, setProxyLoadError] = useState<string | undefined>(
		undefined,
	);
	const [proxyOpen, setProxyOpen] = useState(false);
	const [proxyEnabled, setProxyEnabled] = useState(false);
	const [proxyUrl, setProxyUrl] = useState("");
	const [proxyUsername, setProxyUsername] = useState("");
	const [proxyPassword, setProxyPassword] = useState("");
	const [proxyClearPassword, setProxyClearPassword] = useState(false);
	const [proxyBypass, setProxyBypass] = useState("");
	const [proxySaving, setProxySaving] = useState(false);
	const [proxyTesting, setProxyTesting] = useState(false);
	const [proxyMessage, setProxyMessage] = useState<
		{ tone: "success" | "error"; text: string } | undefined
	>(undefined);
	const [proxyTestResult, setProxyTestResult] = useState<
		ProxyTestResult | undefined
	>(undefined);
	useEffect(() => {
		if (rpc === undefined) {
			return;
		}
		let alive = true;
		void callSubscriptionsAuth<ProxyConfigView>(rpc, "proxyGet", {})
			.then((view) => {
				if (!alive) {
					return;
				}
				rememberProxy(rpc, view);
				setProxy(view);
				setProxyLoadError(undefined);
			})
			.catch((error) => {
				if (alive) {
					proxyPreviews.delete(rpc);
					setProxyLoadError(messageOf(error));
				}
			});
		return () => {
			alive = false;
		};
	}, [rpc]);

	useEffect(() => {
		if (!proxyOpen) {
			return;
		}
		const onKey = (event: KeyboardEvent): void => {
			if (event.key === "Escape") {
				setProxyOpen(false);
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [proxyOpen]);

	const openProxyDialog = useCallback((): void => {
		if (proxy === undefined) {
			return;
		}
		setProxyEnabled(proxy.enabled);
		setProxyUrl(proxy.url);
		setProxyUsername(proxy.username ?? "");
		setProxyPassword("");
		setProxyClearPassword(false);
		setProxyBypass(proxy.bypass.join(", "));
		setProxyMessage(undefined);
		setProxyTestResult(undefined);
		setProxyOpen(true);
	}, [proxy]);

	const saveProxy = useCallback(async (): Promise<void> => {
		if (rpc === undefined) {
			return;
		}
		setProxySaving(true);
		setProxyMessage(undefined);
		try {
			const view = await callSubscriptionsAuth<ProxyConfigView>(
				rpc,
				"proxySet",
				{
					enabled: proxyEnabled,
					url: proxyUrl.trim(),
					username: proxyUsername,
					...proxyPasswordField(proxyClearPassword, proxyPassword),
					bypass: proxyBypass
						.split(/[, \n]/)
						.map((entry) => entry.trim())
						.filter((entry) => entry !== ""),
				},
			);
			rememberProxy(rpc, view);
			setProxy(view);
			setProxyLoadError(undefined);
			setProxyMessage({ tone: "success", text: t("proxySaved") });
			setProxyOpen(false);
		} catch (error) {
			setProxyMessage({
				tone: "error",
				text: t("proxySaveFailed", { message: messageOf(error) }),
			});
		} finally {
			setProxySaving(false);
		}
	}, [
		rpc,
		proxyEnabled,
		proxyUrl,
		proxyUsername,
		proxyPassword,
		proxyClearPassword,
		proxyBypass,
		t,
	]);

	const testProxy = useCallback(async (): Promise<void> => {
		if (rpc === undefined || proxyTesting) {
			return;
		}
		setProxyTesting(true);
		setProxyTestResult(undefined);
		try {
			setProxyTestResult(
				await callSubscriptionsAuth<ProxyTestResult>(rpc, "proxyTest", {
					proxy: {
						url: proxyUrl.trim(),
						...(proxyUsername.trim() !== ""
							? { username: proxyUsername.trim() }
							: {}),
						...(proxyPassword !== "" ? { password: proxyPassword } : {}),
					},
				}),
			);
		} catch (error) {
			setProxyTestResult({
				ok: false,
				viaProxy: false,
				error: messageOf(error),
			});
		} finally {
			setProxyTesting(false);
		}
	}, [rpc, proxyTesting, proxyUrl, proxyUsername, proxyPassword]);

	return {
		proxy,
		proxyPreview: rpc === undefined ? undefined : proxyPreviews.get(rpc),
		proxyLoadError,
		proxyOpen,
		setProxyOpen,
		proxyEnabled,
		setProxyEnabled,
		proxyUrl,
		setProxyUrl,
		proxyUsername,
		setProxyUsername,
		proxyPassword,
		setProxyPassword,
		proxyClearPassword,
		setProxyClearPassword,
		proxyBypass,
		setProxyBypass,
		proxySaving,
		proxyTesting,
		proxyMessage,
		proxyTestResult,
		openProxyDialog,
		saveProxy,
		testProxy,
	};
}

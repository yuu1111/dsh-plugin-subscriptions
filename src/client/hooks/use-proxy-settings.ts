import type { ConnectionHandle } from "@deepseek-ai/dsh-api-remotes/client";
import { useCallback, useEffect, useState } from "react";
import type { SectionTranslate } from "../components/section/translate.js";
import { messageOf, proxyPasswordField } from "../lib/section-helpers.js";
import { callSubscriptionsAuth } from "../lib/subscriptions-rpc.js";
import type { ProxyConfigView, ProxyTestResult } from "../types.js";

/**
 * Proxy settings state: the loaded config, the dialog drafts, and the save/test actions.
 *
 * @param rpc - the logical-RPC caller, absent while the face is missing.
 * @param t - section translate.
 * @returns the state and handlers the proxy card and dialog render from.
 */
export function useProxySettings(
	rpc: ConnectionHandle["rpc"] | undefined,
	t: SectionTranslate,
) {
	// Proxy config as last answered by `proxyGet`/`proxySet`.
	const [proxy, setProxy] = useState<ProxyConfigView | undefined>(undefined);
	const [proxyLoadError, setProxyLoadError] = useState<string | undefined>(
		undefined,
	);
	// Proxy dialog state (draft fields; the password never pre-fills).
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
	// Proxy configuration: load once on mount; the dialog drives proxySet/proxyTest.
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
				setProxy(view);
				setProxyLoadError(undefined);
			})
			.catch((error) => {
				if (alive) {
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
			// Test the dialog's current inputs (they do not need to be saved first);
			// the host builds a throwaway agent for the probe.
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

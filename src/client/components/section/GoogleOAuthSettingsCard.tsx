import type { ConnectionHandle } from "@deepseek-ai/dsh-api-remotes/client";
import { useEffect, useState } from "react";
import type { GoogleOAuthSettingsView } from "../../../plugin/google-oauth-settings.js";
import { callSubscriptionsAuth } from "../../lib/subscriptions-rpc.js";
import { sectionStyles as styles } from "../../styles/section-styles.js";
import type { SectionTranslate } from "./translate.js";

const sourceLabels = {
	settings: "googleOAuthSourceSettings",
	yaml: "googleOAuthSourceYaml",
	environment: "googleOAuthSourceEnvironment",
} as const;

export function GoogleOAuthSettingsCard({
	rpc,
	t,
}: {
	rpc: ConnectionHandle["rpc"];
	t: SectionTranslate;
}) {
	const [state, setState] = useState<GoogleOAuthSettingsView>();
	const [id, setId] = useState("");
	const [secret, setSecret] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState(false);
	useEffect(() => {
		let disposed = false;
		void callSubscriptionsAuth<GoogleOAuthSettingsView>(
			rpc,
			"googleOAuthGet",
			{},
		).then(
			(value) => {
				if (!disposed) {
					setState(value);
				}
			},
			() => {
				if (!disposed) {
					setError(true);
				}
			},
		);
		return () => {
			disposed = true;
		};
	}, [rpc]);

	async function save(clear: boolean) {
		setBusy(true);
		setError(false);
		try {
			setState(
				await callSubscriptionsAuth<GoogleOAuthSettingsView>(
					rpc,
					"googleOAuthSet",
					clear ? { clear: true } : { clientId: id, clientSecret: secret },
				),
			);
			setId("");
		} catch {
			setError(true);
		} finally {
			setSecret("");
			setBusy(false);
		}
	}

	const source =
		state?.source === undefined ? "" : t(sourceLabels[state.source]);
	return (
		<form
			style={styles.card}
			onSubmit={(event) => {
				event.preventDefault();
				if (!busy && state?.writable && id.trim() && secret.trim()) {
					void save(false);
				}
			}}
		>
			<strong>{t("googleOAuthTitle")}</strong>
			<p style={styles.statusLine}>
				{state?.configured
					? t("googleOAuthConfigured", { source })
					: t("googleOAuthUnconfigured")}
			</p>
			{state?.reloadRequired && (
				<p role="status" style={styles.statusLine}>
					{t("googleOAuthReload")}
				</p>
			)}
			{error && (
				<p role="alert" style={styles.errorLine}>
					{t("googleOAuthError")}
				</p>
			)}
			{state?.writable && (
				<>
					<label>
						{t("googleOAuthClientId")}{" "}
						<input
							value={id}
							onChange={(event) => setId(event.target.value)}
							required
							disabled={busy}
							autoComplete="off"
						/>
					</label>
					<label>
						{t("googleOAuthClientSecret")}{" "}
						<input
							type="password"
							value={secret}
							onChange={(event) => setSecret(event.target.value)}
							required
							disabled={busy}
							autoComplete="new-password"
						/>
					</label>
					<div style={styles.cardHeader}>
						<button
							type="submit"
							disabled={busy || !id.trim() || !secret.trim()}
						>
							{t("googleOAuthSave")}
						</button>
						{state.overrideSaved && (
							<button
								type="button"
								disabled={busy}
								onClick={() => void save(true)}
							>
								{t("googleOAuthClear")}
							</button>
						)}
					</div>
				</>
			)}
		</form>
	);
}

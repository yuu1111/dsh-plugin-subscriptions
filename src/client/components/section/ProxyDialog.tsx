import type { useProxySettings } from "../../hooks/use-proxy-settings.js";
import { messageColor, proxyTestText } from "../../lib/section-helpers.js";
import { sectionStyles as styles } from "../../styles/section-styles.js";
import type { SectionTranslate } from "./translate.js";

/**
 * The proxy configuration modal: draft fields plus test, save, and cancel.
 *
 * @param props - the proxy settings state and the section translate.
 * @returns the modal overlay.
 */
export function ProxyDialog(props: {
	settings: ReturnType<typeof useProxySettings>;
	t: SectionTranslate;
}) {
	const { settings, t } = props;
	const {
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
		saveProxy,
		testProxy,
	} = settings;
	return (
		<div style={styles.modalOverlay}>
			<button
				type="button"
				tabIndex={-1}
				aria-hidden="true"
				style={styles.modalBackdrop}
				onClick={() => setProxyOpen(false)}
			/>
			<div style={styles.modal}>
				<div style={styles.modalHeader}>
					<span style={styles.modalTitle}>{t("proxyDialogTitle")}</span>
					<button
						type="button"
						style={{ marginLeft: "auto" }}
						onClick={() => setProxyOpen(false)}
					>
						{t("proxyDialogClose")}
					</button>
				</div>
				<label style={styles.proxyCheck}>
					<input
						type="checkbox"
						checked={proxyEnabled}
						onChange={(event) => setProxyEnabled(event.target.checked)}
					/>
					<span>{t("proxyEnabled")}</span>
				</label>
				<label style={styles.proxyField}>
					<span style={styles.proxyLabel}>{t("proxyUrl")}</span>
					<input
						style={styles.proxyInput}
						value={proxyUrl}
						placeholder={t("proxyUrlPlaceholder")}
						onChange={(event) => setProxyUrl(event.target.value)}
					/>
					<p style={styles.proxyHint}>{t("proxyUrlHint")}</p>
				</label>
				<label style={styles.proxyField}>
					<span style={styles.proxyLabel}>{t("proxyUsername")}</span>
					<input
						style={styles.proxyInput}
						value={proxyUsername}
						placeholder={t("proxyUsernamePlaceholder")}
						onChange={(event) => setProxyUsername(event.target.value)}
					/>
				</label>
				<div style={styles.proxyField}>
					<span style={styles.proxyLabel}>{t("proxyPassword")}</span>
					<input
						type="password"
						style={styles.proxyInput}
						value={proxyPassword}
						placeholder={t("proxyPasswordPlaceholder")}
						onChange={(event) => setProxyPassword(event.target.value)}
					/>
					<label style={styles.proxyCheck}>
						<input
							type="checkbox"
							checked={proxyClearPassword}
							onChange={(event) => setProxyClearPassword(event.target.checked)}
						/>
						<span>{t("proxyClearPassword")}</span>
					</label>
				</div>
				<label style={styles.proxyField}>
					<span style={styles.proxyLabel}>{t("proxyBypass")}</span>
					<input
						style={styles.proxyInput}
						value={proxyBypass}
						placeholder={t("proxyBypassPlaceholder")}
						onChange={(event) => setProxyBypass(event.target.value)}
					/>
					<p style={styles.proxyHint}>{t("proxyBypassHint")}</p>
				</label>
				<p style={styles.proxyHint}>{t("proxyNote")}</p>
				{proxyMessage !== undefined && (
					<p
						style={{
							...styles.proxyMessage,
							color: messageColor(proxyMessage.tone),
						}}
					>
						{proxyMessage.text}
					</p>
				)}
				{proxyTestResult !== undefined && (
					<p
						style={{
							...styles.proxyMessage,
							color: proxyTestResult.ok
								? "var(--dsw-alias-state-success-primary)"
								: "var(--dsw-alias-state-error-primary)",
						}}
					>
						{proxyTestText(t, proxyTestResult)}
					</p>
				)}
				<div
					className="dsh-subscription-dialog-actions"
					style={styles.proxyActions}
				>
					<button
						type="button"
						disabled={proxyTesting}
						onClick={() => {
							void testProxy();
						}}
					>
						{proxyTesting ? t("proxyTesting") : t("proxyTest")}
					</button>
					<button
						type="button"
						className="dsh-subscription-primary"
						disabled={proxySaving}
						onClick={() => {
							void saveProxy();
						}}
					>
						{proxySaving ? t("proxySaving") : t("proxySave")}
					</button>
					<button type="button" onClick={() => setProxyOpen(false)}>
						{t("proxyCancel")}
					</button>
				</div>
			</div>
		</div>
	);
}

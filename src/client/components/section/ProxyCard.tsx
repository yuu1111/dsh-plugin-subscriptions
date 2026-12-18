import { proxyStatusText } from "../../lib/section/section-helpers.js";
import { sectionStyles as styles } from "../../styles/section-styles.js";
import type { ProxyConfigView } from "../../types.js";
import type { SectionTranslate } from "./translate.js";

/**
 * プロキシ設定の状態を表示し、設定ダイアログを開くカード
 *
 * @param props - 埋め込み表示かどうか、プロキシ設定、読み込みエラー、翻訳、ダイアログを開く関数
 * @returns プロキシカード
 */
export function ProxyCard(props: {
	embedded: boolean;
	proxy: Pick<ProxyConfigView, "enabled" | "url" | "error"> | undefined;
	canConfigure: boolean;
	proxyLoadError: string | undefined;
	t: SectionTranslate;
	onConfigure: () => void;
}) {
	const { embedded, proxy, canConfigure, proxyLoadError, t, onConfigure } =
		props;
	return (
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
					disabled={!canConfigure}
					style={{ marginLeft: "auto", flexShrink: 0 }}
					onClick={onConfigure}
				>
					{t("proxyConfigure")}
				</button>
			</div>
			<p style={styles.statusLine}>
				{proxyStatusText(t, proxy, proxyLoadError)}
			</p>
		</div>
	);
}

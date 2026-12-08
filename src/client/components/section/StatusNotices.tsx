import type { SubscriptionsKey } from "../../i18n/locales.js";
import { sectionStyles } from "../../styles/section-styles.js";
import type { ClientVersionSource, ProviderStatus } from "../../types.js";
import type { SectionTranslate } from "./translate.js";

/**
 * クライアントバージョンの取得元ごとの翻訳キー
 */
export const CLIENT_VERSION_SOURCES: Record<
	ClientVersionSource,
	SubscriptionsKey
> = {
	npm: "clientVersionNpm",
	local: "clientVersionLocal",
	fallback: "clientVersionFallback",
	config: "clientVersionConfig",
};

/**
 * Persistent risk & availability banner shown inside the Google Antigravity panel.
 */
export function AntigravityRiskNotice({ t }: { t: SectionTranslate }) {
	return (
		<div
			role="note"
			className="dsh-subscription-antigravity-notice"
			style={sectionStyles.warnBanner}
		>
			<strong style={sectionStyles.warnBannerTitle}>
				{t("antigravityNoticeTitle")}
			</strong>
			<p style={sectionStyles.warnBannerBody}>{t("antigravityNoticeBody")}</p>
		</div>
	);
}

/**
 * The CLI version a route presents, beside the provider name; nothing for routes without one.
 */
export function ClientVersionTag({
	clientVersion,
	t,
}: {
	clientVersion: ProviderStatus["clientVersion"];
	t: SectionTranslate;
}) {
	if (clientVersion === undefined) {
		return null;
	}
	return (
		<span style={sectionStyles.clientVersion} title={t("clientVersionHint")}>
			{t("clientVersion", {
				version: clientVersion.version,
				source: t(CLIENT_VERSION_SOURCES[clientVersion.source]),
			})}
		</span>
	);
}

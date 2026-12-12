import type { RefObject } from "react";
import { dotColor, statusText } from "../../lib/section/section-helpers.js";
import { sectionStyles as styles } from "../../styles/section-styles.js";
import type { ProviderStatus, SubscriptionProvider } from "../../types.js";
import { SubscriptionTabs } from "../common/SubscriptionTabs.js";
import type { SectionTranslate } from "./translate.js";

/**
 * プロバイダーのタブ列
 *
 * @param props - タブ ID の接頭辞、並び順のプロバイダー、状態、選択中のプロバイダー、翻訳、選択と参照の受け口
 * @returns タブ列
 */
export function ProviderTabs(props: {
	prefix: string;
	sortedProviders: readonly { id: SubscriptionProvider; name: string }[];
	statuses: Partial<Record<SubscriptionProvider, ProviderStatus>>;
	activeProvider: SubscriptionProvider;
	t: SectionTranslate;
	onSelect: (provider: SubscriptionProvider) => void;
	tabRefs: RefObject<Partial<Record<SubscriptionProvider, HTMLButtonElement>>>;
}) {
	const {
		prefix,
		sortedProviders,
		statuses,
		activeProvider,
		t,
		onSelect,
		tabRefs,
	} = props;
	return (
		<SubscriptionTabs
			prefix={prefix}
			label={t("providerTabs")}
			active={activeProvider}
			scrollLeftLabel={t("scrollProvidersLeft")}
			scrollRightLabel={t("scrollProvidersRight")}
			onSelect={onSelect}
			tabRefs={tabRefs}
			tabs={sortedProviders.map(({ id, name }) => {
				const status = statuses[id];
				const displayName = status?.displayName || name;
				return {
					key: id,
					id,
					label: displayName,
					provider: id,
					ariaLabel: `${displayName} — ${statusText(t, status)}`,
					content: (
						<>
							<span
								aria-hidden="true"
								style={{ ...styles.dot, background: dotColor(status) }}
							/>
							{displayName}
						</>
					),
				};
			})}
		/>
	);
}

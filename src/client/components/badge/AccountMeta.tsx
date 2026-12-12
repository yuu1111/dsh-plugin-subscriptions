import type {
	AccountUsageDisplay,
	Translate,
} from "../../lib/badge/usage-badge-types.js";
import { usageBadgeStyles as styles } from "../../styles/usage-badge-styles.js";

/**
 * 1 アカウントの表示名とプランを並べて表示するコンポーネント
 *
 * @returns アカウントのメタ情報の要素
 */
export function AccountMeta({
	account,
	translate,
}: {
	account: AccountUsageDisplay;
	translate: Translate;
}) {
	const parts = [
		account.account ?? account.key,
		account.plan === undefined
			? undefined
			: translate("usagePlan", { plan: account.plan }),
	].filter((part): part is string => part !== undefined && part !== "");
	return (
		<span style={styles.providerMeta} title={account.account}>
			{account.isDefault && (
				<span
					style={styles.defaultStar}
					role="img"
					aria-label={translate("quotaDefaultAccount")}
					title={translate("quotaDefaultAccount")}
				>
					★{" "}
				</span>
			)}
			{parts.join(" · ")}
		</span>
	);
}

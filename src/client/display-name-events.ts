import type { SubscriptionProvider } from "./SubscriptionsSection.js";

/**
 * Notify mounted views after a successful save, without another quota request.
 */
export const DISPLAY_NAME_CHANGED = "dsh-subscriptions-display-name-changed";

/**
 * 表示名変更イベントの内容
 */
export interface DisplayNameChange {
	provider: SubscriptionProvider;
	displayName?: string;
}

/**
 * 表示名の保存成功を、表示中のビューへ通知する
 *
 * @param provider - 表示名を変更したプロバイダー
 * @param displayName - 保存後の表示名（未設定へ戻した場合は省略）
 */
export function notifyDisplayNameChange(
	provider: SubscriptionProvider,
	displayName?: string,
) {
	window.dispatchEvent(
		new CustomEvent<DisplayNameChange>(DISPLAY_NAME_CHANGED, {
			detail: {
				provider,
				...(displayName?.trim() ? { displayName: displayName.trim() } : {}),
			},
		}),
	);
}

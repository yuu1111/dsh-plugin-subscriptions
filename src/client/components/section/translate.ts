import type { SubscriptionsKey } from "../../i18n/locales.js";

/**
 * セクション内で使う、翻訳キーとパラメータから文言を返す関数の型
 */
export type SectionTranslate = (
	key: SubscriptionsKey,
	params?: Record<string, unknown>,
) => string;

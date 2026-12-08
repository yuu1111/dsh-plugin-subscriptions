import { en } from "./en.js";
import { ja } from "./ja.js";
import { zh } from "./zh.js";

/**
 * Subscriptions 名前空間のキーのユニオン型。キー集合の基準は en。
 */
export type SubscriptionsKey = keyof typeof en;

/**
 * Subscriptions 名前空間に登録するロケール辞書。
 */
export const subscriptionsLocales = { zh, en, ja };

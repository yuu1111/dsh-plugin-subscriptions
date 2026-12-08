/** Copy dictionaries for the Subscriptions settings section. */

import { en } from "./en.js";
import { zh } from "./zh.js";

/**
 * The Subscriptions namespace key union (en is the key-set source of truth).
 */
export type SubscriptionsKey = keyof typeof en;

/**
 * Locale dictionaries registered under the Subscriptions namespace.
 */
export const subscriptionsLocales = { zh, en };

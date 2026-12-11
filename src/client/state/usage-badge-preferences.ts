import { useSyncExternalStore } from "react";

/**
 * 表示だけを変える設定
 *
 * 認証情報やアカウント履歴は保存しない
 */
export type UsageBadgeMode = "recent" | "hidden";

const MODE_KEY = "dsh.subscriptions.usageBadgeMode";
const MODE_EVENT = "dsh:subscriptions:usage-badge-mode";

/**
 * ブラウザーに保存した設定を読む
 *
 * ストレージへのアクセスが拒否されたら既定の表示を維持する
 *
 * @returns 現在の表示モード
 */
export function readUsageBadgeMode(): UsageBadgeMode {
	if (typeof window === "undefined") {
		return "recent";
	}
	try {
		return window.localStorage.getItem(MODE_KEY) === "hidden"
			? "hidden"
			: "recent";
	} catch (error) {
		if (!(error instanceof DOMException) || error.name !== "SecurityError") {
			throw error;
		}
		return "recent";
	}
}

/**
 * 保存してから変更を通知する
 *
 * 書き込みが拒否された場合は、設定欄でその旨を知らせる
 *
 * @param mode - 保存する表示モード
 */
export function setUsageBadgeMode(mode: UsageBadgeMode): void {
	if (mode !== "recent" && mode !== "hidden") {
		throw new TypeError("Invalid subscription usage display mode");
	}
	window.localStorage.setItem(MODE_KEY, mode);
	window.dispatchEvent(new Event(MODE_EVENT));
}

/**
 * 同じタブからの書き込みにはカスタムイベントを使い、別のタブからの書き込みには storage イベントを使う
 *
 * @param notify - 変更時に呼ぶコールバック
 * @returns 購読を解除する関数
 */
export function subscribeUsageBadgeMode(notify: () => void): () => void {
	const onStorage = (event: StorageEvent): void => {
		if (event.key === MODE_KEY || event.key === null) {
			notify();
		}
	};
	window.addEventListener(MODE_EVENT, notify);
	window.addEventListener("storage", onStorage);
	return () => {
		window.removeEventListener(MODE_EVENT, notify);
		window.removeEventListener("storage", onStorage);
	};
}

/**
 * 設定欄とマウント済みのすべてのバッジで共用する React のスナップショット
 *
 * @returns 現在の表示モード
 */
export function useUsageBadgeMode(): UsageBadgeMode {
	return useSyncExternalStore(
		subscribeUsageBadgeMode,
		readUsageBadgeMode,
		() => "recent",
	);
}

/**
 * バッジの表示・非表示とは独立した設定
 *
 * 既定では従来どおり使用済みの割合を表示する
 */
export type QuotaDisplayMode = "used" | "remaining";

const QUOTA_KEY = "dsh.subscriptions.quotaDisplayMode";
const QUOTA_EVENT = "dsh:subscriptions:quota-display-mode";

/**
 * ブラウザーに保存した設定を読む
 *
 * ストレージへのアクセスが拒否されたら既定の表示を維持する
 *
 * @returns 現在の表示モード
 */
export function readQuotaDisplayMode(): QuotaDisplayMode {
	if (typeof window === "undefined") {
		return "used";
	}
	try {
		return window.localStorage.getItem(QUOTA_KEY) === "remaining"
			? "remaining"
			: "used";
	} catch (error) {
		if (!(error instanceof DOMException) || error.name !== "SecurityError") {
			throw error;
		}
		return "used";
	}
}

/**
 * 保存してから変更を通知する
 *
 * 書き込みが拒否された場合は、設定欄でその旨を知らせる
 *
 * @param mode - 保存する表示モード
 */
export function setQuotaDisplayMode(mode: QuotaDisplayMode): void {
	if (mode !== "used" && mode !== "remaining") {
		throw new TypeError("Invalid subscription usage display mode");
	}
	window.localStorage.setItem(QUOTA_KEY, mode);
	window.dispatchEvent(new Event(QUOTA_EVENT));
}

/**
 * 同じタブからの書き込みにはカスタムイベントを使い、別のタブからの書き込みには storage イベントを使う
 *
 * @param notify - 変更時に呼ぶコールバック
 * @returns 購読を解除する関数
 */
export function subscribeQuotaDisplayMode(notify: () => void): () => void {
	const onStorage = (event: StorageEvent): void => {
		if (event.key === QUOTA_KEY || event.key === null) {
			notify();
		}
	};
	window.addEventListener(QUOTA_EVENT, notify);
	window.addEventListener("storage", onStorage);
	return () => {
		window.removeEventListener(QUOTA_EVENT, notify);
		window.removeEventListener("storage", onStorage);
	};
}

/**
 * 設定欄とマウント済みのすべてのバッジで共用する React のスナップショット
 *
 * @returns 現在の表示モード
 */
export function useQuotaDisplayMode(): QuotaDisplayMode {
	return useSyncExternalStore(
		subscribeQuotaDisplayMode,
		readQuotaDisplayMode,
		() => "used",
	);
}

/**
 * サイドバーの起動項目を表示するかどうかの設定
 *
 * 非表示にしても消えるのはサイドバーの項目だけで、
 * ページの登録は残るため、「設定 → Subscriptions」から開ける
 */
export type SidebarEntryMode = "shown" | "hidden";

const SIDEBAR_KEY = "dsh.subscriptions.sidebarEntry";
const SIDEBAR_EVENT = "dsh:subscriptions:sidebar-entry";

/**
 * ブラウザーに保存した設定を読む
 *
 * ストレージへのアクセスが拒否されたら、起動項目は既定の表示のままにする
 *
 * @returns 現在のサイドバー表示モード
 */
export function readSidebarEntry(): SidebarEntryMode {
	if (typeof window === "undefined") {
		return "shown";
	}
	try {
		return window.localStorage.getItem(SIDEBAR_KEY) === "hidden"
			? "hidden"
			: "shown";
	} catch (error) {
		if (!(error instanceof DOMException) || error.name !== "SecurityError") {
			throw error;
		}
		return "shown";
	}
}

/**
 * 保存してから変更を通知する
 *
 * 書き込みが拒否された場合は、設定欄でその旨を知らせる
 *
 * @param mode - 保存するサイドバー表示モード
 */
export function setSidebarEntry(mode: SidebarEntryMode): void {
	if (mode !== "shown" && mode !== "hidden") {
		throw new TypeError("Invalid subscription sidebar entry mode");
	}
	window.localStorage.setItem(SIDEBAR_KEY, mode);
	window.dispatchEvent(new Event(SIDEBAR_EVENT));
}

/**
 * 同じタブからの書き込みにはカスタムイベントを使い、別のタブからの書き込みには storage イベントを使う
 *
 * @param notify - 変更時に呼ぶコールバック
 * @returns 購読を解除する関数
 */
export function subscribeSidebarEntry(notify: () => void): () => void {
	const onStorage = (event: StorageEvent): void => {
		if (event.key === SIDEBAR_KEY || event.key === null) {
			notify();
		}
	};
	window.addEventListener(SIDEBAR_EVENT, notify);
	window.addEventListener("storage", onStorage);
	return () => {
		window.removeEventListener(SIDEBAR_EVENT, notify);
		window.removeEventListener("storage", onStorage);
	};
}

/**
 * 設定欄で使う共有 React スナップショット
 *
 * @returns 現在のサイドバー表示モード
 */
export function useSidebarEntry(): SidebarEntryMode {
	return useSyncExternalStore(
		subscribeSidebarEntry,
		readSidebarEntry,
		() => "shown",
	);
}

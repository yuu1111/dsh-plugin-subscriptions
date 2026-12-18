import { useSyncExternalStore } from "react";

function browserChoice<const T extends string>(
	key: string,
	fallback: T,
	alternate: T,
) {
	const eventName = `dsh:subscriptions:${key}`;
	const storageKey = `dsh.subscriptions.${key}`;
	const read = (): T => {
		if (typeof window === "undefined") {
			return fallback;
		}
		try {
			return window.localStorage.getItem(storageKey) === alternate
				? alternate
				: fallback;
		} catch (error) {
			if (!(error instanceof DOMException) || error.name !== "SecurityError") {
				throw error;
			}
			return fallback;
		}
	};
	const subscribe = (notify: () => void) => {
		const storage = (event: StorageEvent) => {
			if (event.key === storageKey || event.key === null) {
				notify();
			}
		};
		window.addEventListener(eventName, notify);
		window.addEventListener("storage", storage);
		return () => {
			window.removeEventListener(eventName, notify);
			window.removeEventListener("storage", storage);
		};
	};
	return {
		useValue: () => useSyncExternalStore(subscribe, read, () => fallback),
		set: (value: string) => {
			if (value !== fallback && value !== alternate) {
				throw new TypeError("Invalid quota display preference");
			}
			window.localStorage.setItem(storageKey, value);
			window.dispatchEvent(new Event(eventName));
		},
	};
}

export const usageBadgeStyle = browserChoice(
	"usageBadgeStyle",
	"text",
	"compact",
);
export const budgetTargetLine = browserChoice("budgetTargetLine", "on", "off");

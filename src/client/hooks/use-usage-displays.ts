import type { ConnectionHandle } from "@deepseek-ai/dsh-api-remotes/client";
import { useSyncExternalStore } from "react";
import { BADGE_FORCE_MIN_INTERVAL_MS } from "../../usage/badge-refresh-policy.js";
import {
	DISPLAY_NAME_CHANGED,
	type DisplayNameChange,
} from "../lib/accounts/display-name-events.js";
import { PROVIDER_NAMES } from "../lib/badge/usage-badge-display.js";
import { handlePollFailure, pollUsage } from "../lib/badge/usage-badge-poll.js";
import type {
	ProviderUsageDisplay,
	StatusResponse,
} from "../lib/badge/usage-badge-types.js";
import { subscribeUsage } from "../lib/usage/usage-cache.js";
import type { UsageBadgeMode } from "../state/usage-badge-preferences.js";
import type { ProviderUsage, SubscriptionProvider } from "../types.js";

const USAGE_POLL_INTERVAL_MS = 15 * 60_000;
const EMPTY = {
	displays: [] as ProviderUsageDisplay[],
	refreshing: false,
	failure: undefined as string | undefined,
};
const emptySnapshot = () => EMPTY;
const noop = () => undefined;
const noSubscribe = () => noop;
const noRefresh = async () => undefined;

class BadgeUsageStore {
	private snapshot = EMPTY;
	private readonly listeners = new Set<() => void>();
	private readonly statusRef: { current: StatusResponse | undefined } = {
		current: undefined,
	};
	private readonly lastKnown = new Map<string, ProviderUsage>();
	private readonly failedAccounts = new Map<string, string>();
	private readonly recentNames = new Map<
		SubscriptionProvider,
		{ revision: number; name: string }
	>();
	private revision = 0;
	private cleanup: (() => void) | undefined;
	private round: { force: boolean; promise: Promise<void> } | undefined;
	private queued: Promise<void> | undefined;
	private lastForcedAt = Number.NEGATIVE_INFINITY;
	private cachePending = false;
	private statusError: string | undefined;

	constructor(private readonly rpc: ConnectionHandle["rpc"]) {}

	readonly getSnapshot = () => this.snapshot;

	readonly subscribe = (listener: () => void) => {
		this.listeners.add(listener);
		if (this.listeners.size === 1) {
			const off = subscribeUsage(this.rpc, this.syncCache);
			window.addEventListener("focus", this.syncCache);
			window.addEventListener(DISPLAY_NAME_CHANGED, this.rename);
			const timer = setInterval(() => {
				void this.request(false);
			}, USAGE_POLL_INTERVAL_MS);
			this.cleanup = () => {
				off();
				window.removeEventListener("focus", this.syncCache);
				window.removeEventListener(DISPLAY_NAME_CHANGED, this.rename);
				clearInterval(timer);
			};
			void this.request(false);
		}
		return () => {
			this.listeners.delete(listener);
			if (this.listeners.size === 0) {
				this.cleanup?.();
			}
		};
	};

	readonly refresh = () => this.request(true);

	private update(values: Partial<typeof EMPTY>): void {
		this.snapshot = { ...this.snapshot, ...values };
		for (const listener of this.listeners) {
			listener();
		}
	}

	private readonly rename = (event: Event) => {
		const { provider, displayName } = (event as CustomEvent<DisplayNameChange>)
			.detail;
		const name = displayName || PROVIDER_NAMES[provider];
		this.recentNames.set(provider, { revision: ++this.revision, name });
		this.update({
			displays: this.snapshot.displays.map((row) =>
				row.provider === provider ? { ...row, name } : row,
			),
		});
	};

	private readonly syncCache = () => {
		this.cachePending = true;
		if (this.round === undefined && this.queued === undefined) {
			void this.start(false, true);
		}
	};

	private request(wantForce: boolean): Promise<void> {
		if (this.queued !== undefined) {
			return this.queued;
		}
		const force =
			wantForce &&
			Date.now() - this.lastForcedAt >= BADGE_FORCE_MIN_INTERVAL_MS;
		if (this.round === undefined) {
			return this.start(force, false);
		}
		if (!force || this.round.force) {
			return this.round.promise;
		}
		this.queued = this.round.promise.then(() => {
			this.queued = undefined;
			return this.start(true, false);
		});
		return this.queued;
	}

	private start(force: boolean, cacheOnly: boolean): Promise<void> {
		if (force) {
			this.lastForcedAt = Date.now();
		}
		if (cacheOnly) {
			this.cachePending = false;
		}
		const promise = Promise.resolve().then(async () => {
			if (!cacheOnly) {
				this.update({ refreshing: true });
			}
			try {
				const failure = await pollUsage({
					rpc: this.rpc,
					cacheOnly,
					force,
					revision: this.revision,
					statusRef: this.statusRef,
					lastKnown: this.lastKnown,
					failedAccounts: this.failedAccounts,
					recentNames: this.recentNames,
					isMounted: () => true,
					setDisplays: (displays) => this.update({ displays }),
				});
				if (!cacheOnly) {
					this.statusError = undefined;
				}
				this.update({ failure: this.statusError ?? failure });
			} catch (error) {
				if (!cacheOnly) {
					this.statusError =
						error instanceof Error ? error.message : String(error);
					handlePollFailure(this.rpc, this.lastKnown.keys(), true, (stale) =>
						this.update({ displays: stale(this.snapshot.displays) }),
					);
					this.update({ failure: this.statusError });
				}
			} finally {
				this.finishRound();
			}
		});
		this.round = { force, promise };
		return promise;
	}

	private finishRound(): void {
		this.round = undefined;
		if (this.queued !== undefined) {
			return;
		}
		this.update({ refreshing: false });
		if (this.cachePending && this.listeners.size > 0) {
			void this.start(false, true);
		}
	}
}

const stores = new WeakMap<ConnectionHandle["rpc"], BadgeUsageStore>();

function usageStore(rpc: ConnectionHandle["rpc"]): BadgeUsageStore {
	let store = stores.get(rpc);
	if (store === undefined) {
		store = new BadgeUsageStore(rpc);
		stores.set(rpc, store);
	}
	return store;
}

export function useUsageDisplays(
	rpc: ConnectionHandle["rpc"] | undefined,
	displayMode: UsageBadgeMode,
) {
	const store =
		rpc !== undefined && displayMode !== "hidden" ? usageStore(rpc) : undefined;
	const state = useSyncExternalStore(
		store?.subscribe ?? noSubscribe,
		store?.getSnapshot ?? emptySnapshot,
		emptySnapshot,
	);
	return { ...state, refresh: store?.refresh ?? noRefresh };
}

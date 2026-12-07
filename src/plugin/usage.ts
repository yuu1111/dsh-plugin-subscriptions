import type { Context } from "@deepseek-ai/cordis";
import type { RequestEnd } from "../core/request-end.js";
import type { HostSessionQuery } from "../usage/host-events.js";
import { PreTracking } from "../usage/pre-tracking.js";
import { UsageService } from "../usage/service.js";
import { WindowStore } from "../usage/window-store.js";

export interface UsageTracking {
	usageStore: WindowStore;
	usageService: UsageService;
	onRequestEnd: (end: RequestEnd) => void;
}

/**
 * The usage window store, the earlier-history scan and the usage service. The
 * effects are registered in this order (store, scan, service), so they are
 * disposed in the reverse order.
 */
export function createUsageTracking(
	ctx: Context,
	onWarn: (message: string) => void,
): UsageTracking {
	const usageStore = new WindowStore({ onWarn });
	ctx.effect(
		() => () => usageStore.dispose(),
		"dsh-plugin-subscriptions: usage window store",
	);
	const preTracking = new PreTracking({
		onWarn,
		trackingStartedAt: async () => {
			await usageStore.ready;
			return usageStore.trackingStartedAt;
		},
	});
	ctx.inject(["sessionQuery", "sessionPersistence"], (queryCtx) => {
		queryCtx.effect(
			() =>
				preTracking.attach(queryCtx.get("sessionQuery") as HostSessionQuery),
			"dsh-plugin-subscriptions: earlier usage history scan",
		);
	});
	const usageService = new UsageService({ store: usageStore, preTracking });
	ctx.effect(
		() => () => {
			usageService.dispose();
		},
		"dsh-plugin-subscriptions: usage service",
	);
	const onRequestEnd = (end: RequestEnd): void => {
		usageStore.recordRequest(end);
	};
	return { usageStore, usageService, onRequestEnd };
}

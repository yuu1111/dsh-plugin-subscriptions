import type { Context } from "@deepseek-ai/cordis";
import type { RequestEnd } from "../core/request-end.js";
import { UsageService } from "../usage/service.js";
import { WindowStore } from "../usage/store/window-store.js";
import type { HostSessionQuery } from "../usage/tracking/host-events.js";
import { PreTracking } from "../usage/tracking/pre-tracking.js";

/**
 * 使用量の追跡に使うストア・サービス・リクエスト終了フック
 */
export interface UsageTracking {
	usageStore: WindowStore;
	usageService: UsageService;
	onRequestEnd: (end: RequestEnd) => void;
}

/**
 * 使用量ウィンドウのストア、過去の履歴の走査、使用量サービスをまとめる
 * エフェクトはストア、走査、サービスの順に登録するため、破棄は逆順になる
 *
 * @param ctx - プラグインのコンテキスト
 * @param onWarn - 警告の通知先
 * @returns 使用量追跡の一式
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

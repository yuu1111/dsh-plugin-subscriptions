import type { Context as ClientContext } from "@deepseek-ai/cordis";
import type { ConnectionHandle } from "@deepseek-ai/dsh-api-remotes/client";
import type {} from "@deepseek-ai/dsh-client-locale/client";
import type { CommandUiContract } from "@deepseek-ai/dsh-client-ui-commands/client";
import type {} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import type {
	ModelDirectoriesLike,
	SpeedSelectInjected,
	SpeedSelectState,
} from "./components/badge/SpeedSelect.js";
import {
	createSpeedLoader,
	createSpeedSetter,
	fastDescriptionKey,
	SpeedSelect,
} from "./components/badge/SpeedSelect.js";
import { SubagentSubscriptionUsageBadge } from "./components/badge/SubagentSubscriptionUsageBadge.js";
import { SubscriptionUsageBadge } from "./components/badge/SubscriptionUsageBadge.js";
import { SubscriptionNavIcon } from "./components/common/SubscriptionNavIcon.js";
import type { ImageGenerateToolviewInjected } from "./components/toolviews/ImageGenerateToolview.js";
import {
	createImageLoader,
	ImageGenerateToolview,
} from "./components/toolviews/ImageGenerateToolview.js";
import type { VideoGenerateToolviewInjected } from "./components/toolviews/VideoGenerateToolview.js";
import {
	createVideoLoader,
	VideoGenerateToolview,
} from "./components/toolviews/VideoGenerateToolview.js";
import type { SubscriptionsKey } from "./i18n/locales.js";
import { subscriptionsLocales } from "./i18n/locales.js";
import { createCurrentModelReader } from "./lib/badge/current-model-reader.js";
import type { SubscriptionUsageBadgeInjected } from "./lib/badge/usage-badge-types.js";
import { fastCommandDescription } from "./lib/fast-command.js";
import type { SubscriptionsPageInjected } from "./pages/SubscriptionsPage.js";
import { SubscriptionsPage } from "./pages/SubscriptionsPage.js";
import { SubscriptionsSection } from "./pages/SubscriptionsSection.js";
import type { SubscriptionsSectionInjected } from "./pages/section-props.js";
import {
	readSidebarEntry,
	subscribeSidebarEntry,
} from "./state/usage-badge-preferences.js";

export type {
	SpeedSelectInjected,
	SpeedSelectProps,
	SpeedState,
	SpeedTier,
} from "./components/badge/SpeedSelect.js";
export type { SubscriptionUsageBadgeProps } from "./components/badge/SubscriptionUsageBadge.js";
export type {
	ImageGenerateToolviewInjected,
	ImageGenerateToolviewProps,
} from "./components/toolviews/ImageGenerateToolview.js";
export type {
	VideoGenerateToolviewInjected,
	VideoGenerateToolviewProps,
} from "./components/toolviews/VideoGenerateToolview.js";
export type {
	UsageDashboardInjected,
	UsageDashboardProps,
} from "./components/usage/UsageDashboard.js";
export type { SubscriptionsKey } from "./i18n/locales.js";
export type { SubscriptionUsageBadgeInjected } from "./lib/badge/usage-badge-types.js";
export type {
	SubscriptionsPageInjected,
	SubscriptionsPageProps,
	SubscriptionsPageTab,
} from "./pages/SubscriptionsPage.js";
export type {
	SubscriptionsSectionInjected,
	SubscriptionsSectionProps,
} from "./pages/section-props.js";

declare module "@deepseek-ai/dsh-client-ui-slots" {
	interface SlotMap {
		"settings.section.icon": {
			kind: "list";
			scope: "root";
			inline: true;
			owner: { size: number; active: boolean };
		};
		"sidebar.panellist": {
			kind: "list";
			scope: "root";
			owner: { size: number; active: boolean };
		};
		main: { kind: "keyed"; scope: "root" };
	}

	interface LocaleNamespaceMap {
		"settings.subscriptions": SubscriptionsKey;
	}
}

const NS = "settings.subscriptions";
const SUBSCRIPTIONS_PANEL_ID = "subscriptions";

/**
 * シェルが提供する任意の `layout` サービスのうち、ここで使う部分の型
 */
interface PanelNavigation {
	readonly panelInfo: {
		getSnapshot(): { readonly activePanelId: string | null };
	};
	selectPanel(panelId: string | null): void;
}

/**
 * 任意のパネル遷移サービスを呼び出し時に取得する
 */
function panelNavigation(ctx: ClientContext): PanelNavigation | undefined {
	return ctx.get("layout") as PanelNavigation | undefined;
}

/**
 * 必須サービス（cordis fiber の inject）: `slots` は登録先となるスロット、
 */
export const inject = ["slots", "connection", "locale"];

function isClientConnection(
	value: unknown,
): value is Pick<ConnectionHandle, "rpc"> {
	return (
		typeof value === "object" &&
		value !== null &&
		"rpc" in value &&
		typeof value.rpc === "object" &&
		value.rpc !== null &&
		"call" in value.rpc &&
		typeof value.rpc.call === "function"
	);
}

/**
 * スロット台帳に `settings.section` が宣言されてから Subscriptions セクションを登録する
 *
 * @param ctx - クライアントのルートコンテキスト
 */
export function apply(ctx: ClientContext): void {
	ctx.effect(
		() => ctx.locale.register(NS, subscriptionsLocales),
		"dsh-plugin-subscriptions: copy dictionaries",
	);
	ctx.effect(() => {
		const style = document.createElement("style");
		style.setAttribute("data-plugin", "dsh-plugin-subscriptions");
		style.textContent =
			'div[role="dialog"][aria-modal="true"]:has(> nav) { padding-top: 14px; }';
		document.head.appendChild(style);
		return () => style.remove();
	}, "dsh-plugin-subscriptions: settings panel breathing room");
	const connection: unknown = ctx.get("connection");
	if (!isClientConnection(connection)) {
		throw new Error(
			"dsh-plugin-subscriptions: the connection service has no client rpc caller",
		);
	}
	const t = ctx.locale.bind(NS) as SubscriptionsSectionInjected["t"];
	const injected = (): SubscriptionsSectionInjected => ({
		rpc: connection.rpc,
		t,
		openUsageDashboard:
			panelNavigation(ctx) === undefined
				? undefined
				: () => {
						panelNavigation(ctx)?.selectPanel(SUBSCRIPTIONS_PANEL_ID);
					},
	});
	ctx.slots.inject("settings.section", () =>
		ctx.slots.register(
			{
				name: "settings.section",
				id: "subscriptions",
				order: 90,
				label: () => t("nav"),
				inject: injected,
			},
			SubscriptionsSection,
		),
	);
	ctx.slots.inject("settings.section.icon", () =>
		ctx.slots.register(
			{
				name: "settings.section.icon",
				id: "subscriptions",
			},
			SubscriptionNavIcon,
		),
	);

	const pageInjected = (): SubscriptionsPageInjected => ({
		rpc: connection.rpc,
		t,
	});
	ctx.slots.inject("main", () =>
		ctx.slots.register(
			{
				name: "main",
				key: SUBSCRIPTIONS_PANEL_ID,
				inject: pageInjected,
			},
			SubscriptionsPage,
		),
	);

	ctx.effect(() => {
		let disposeLauncher: (() => void) | undefined;
		const sync = (): void => {
			const shown = readSidebarEntry() === "shown";
			if (shown === (disposeLauncher !== undefined)) {
				return;
			}
			if (shown) {
				disposeLauncher = ctx.slots.inject("sidebar.panellist", () =>
					ctx.slots.register(
						{
							name: "sidebar.panellist",
							id: SUBSCRIPTIONS_PANEL_ID,
							order: 20,
							label: () => t("nav"),
						},
						SubscriptionNavIcon,
					),
				);
				return;
			}
			disposeLauncher?.();
			disposeLauncher = undefined;
			const navigation = panelNavigation(ctx);
			if (
				navigation?.panelInfo.getSnapshot().activePanelId ===
				SUBSCRIPTIONS_PANEL_ID
			) {
				navigation.selectPanel(null);
			}
		};
		const unsubscribe = subscribeSidebarEntry(sync);
		sync();
		return () => {
			unsubscribe();
			disposeLauncher?.();
		};
	}, "dsh-plugin-subscriptions: sidebar launcher preference");

	const toolviewInjected = (): ImageGenerateToolviewInjected => ({
		load: createImageLoader(connection.rpc),
	});
	ctx.slots.inject("tool.call.toolview", () =>
		ctx.slots.register(
			{
				name: "tool.call.toolview",
				key: "image_generate",
				locale: NS,
				inject: toolviewInjected,
			},
			ImageGenerateToolview,
		),
	);

	const videoToolviewInjected = (): VideoGenerateToolviewInjected => ({
		loadVideo: createVideoLoader(connection.rpc),
	});
	ctx.slots.inject("tool.call.toolview", () =>
		ctx.slots.register(
			{
				name: "tool.call.toolview",
				key: "video_generate",
				locale: NS,
				inject: videoToolviewInjected,
			},
			VideoGenerateToolview,
		),
	);

	const models = (): ModelDirectoriesLike | undefined =>
		ctx.get("modelDirectories") as ModelDirectoriesLike | undefined;
	ctx.slots.inject("conversation.input.right", () =>
		ctx.slots.register(
			{
				name: "conversation.input.right",
				id: "codex-speed",
				order: 0,
				locale: NS,
				inject: (sessionId: string): SpeedSelectInjected => ({
					loadSpeed: createSpeedLoader(connection, models, sessionId),
					setSpeed: createSpeedSetter(connection, sessionId, models),
				}),
			},
			SpeedSelect,
		),
	);

	ctx.slots.inject("conversation.composer.dock", () =>
		ctx.slots.register(
			{
				name: "conversation.composer.dock",
				id: "subscription-usage",
				order: 10,
				locale: NS,
				inject: (sessionId: string): SubscriptionUsageBadgeInjected => ({
					rpc: connection.rpc,
					currentModel: createCurrentModelReader(models, sessionId),
				}),
			},
			SubscriptionUsageBadge,
		),
	);
	ctx.slots.inject("conversation.session.header.utilities", () =>
		ctx.slots.register(
			{
				name: "conversation.session.header.utilities",
				id: "subagent-subscription-usage",
				order: 10,
				locale: NS,
				inject: () => ({ rpc: connection.rpc }),
			},
			SubagentSubscriptionUsageBadge,
		),
	);

	ctx.inject(["commandUi"], (scope: ClientContext) => {
		const command = scope.get("commandUi") as CommandUiContract;
		const selections = new WeakMap<object, SpeedSelectState>();
		scope.effect(
			() =>
				command.register({
					name: "fast",
					description: fastCommandDescription(() => t("commandFast")),
					available: () => true,
					ui: {
						kind: "popupSelect",
						options: async (session) => {
							const state = await createSpeedLoader(
								connection,
								models,
								session.sessionId,
							)();
							if (!state.visible) {
								throw new Error(t("commandFastUnavailable"));
							}
							return (
								[
									{
										id: "standard",
										label: t("speedStandard"),
										detail: t("speedStandardDescription"),
									},
									{
										id: "fast",
										label: t("speedFast"),
										detail: t(fastDescriptionKey(state.provider)),
									},
								] as const
							).map((option) => {
								const row = { ...option, active: option.id === state.tier };
								selections.set(row, state);
								return row;
							});
						},
						onSelect: async (option, session) => {
							const state = selections.get(option);
							if (
								state === undefined ||
								(option.id !== "standard" && option.id !== "fast") ||
								!(await createSpeedSetter(
									connection,
									session.sessionId,
									models,
								)(option.id, state.model, state.provider))
							) {
								throw new Error(t("commandFastUnavailable"));
							}
						},
					},
				}),
			"dsh-plugin-subscriptions: /fast contribution",
		);
	});
}

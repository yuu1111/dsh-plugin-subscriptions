import assert from "node:assert/strict";
import { test } from "node:test";
import type { ToolCallBlock } from "@deepseek-ai/dsh-client-ui-conversation/client";
import { PartialArguments } from "@deepseek-ai/dsh-util-values";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AccountWindows } from "../../src/client/components/badge/AccountWindows.js";
import { CodexExhaustionNotice } from "../../src/client/components/badge/CodexExhaustionNotice.js";
import {
	SubscriptionUsageBadge,
	type SubscriptionUsageBadgeProps,
} from "../../src/client/components/badge/SubscriptionUsageBadge.js";
import { ImageGenerateToolview } from "../../src/client/components/toolviews/ImageGenerateToolview.js";
import { VideoGenerateToolview } from "../../src/client/components/toolviews/VideoGenerateToolview.js";
import { en } from "../../src/client/i18n/en.js";
import { ja } from "../../src/client/i18n/ja.js";
import { zh } from "../../src/client/i18n/zh.js";
import { createCurrentModelReader } from "../../src/client/lib/badge/current-model-reader.js";
import {
	collapsedDisplays,
	compactSegment,
	enabledBadgeRoster,
	expandedDisplays,
	fallbackTranslate,
	previewWindows,
	retainSubscriptionSelection,
} from "../../src/client/lib/badge/usage-badge-display.js";
import type {
	ProviderUsageDisplay,
	SubscriptionUsageBadgeInjected,
} from "../../src/client/lib/badge/usage-badge-types.js";
import { visibleUsageWindows } from "../../src/client/lib/usage/usage-window-filter.js";
import type { UsageWindow } from "../../src/client/types.js";
import { defined } from "../../src/core/defined.js";
import { setupDom } from "../support/dom.js";
import { interpolate } from "../support/interpolate.js";

void test("media tool views render the preparing phase before arguments are available", () => {
	for (const [Component, name] of [
		[ImageGenerateToolview, "image_generate"],
		[VideoGenerateToolview, "video_generate"],
	] as const) {
		const block = {
			phase: "preparing" as const,
			callId: "media-call",
			name,
			turn: 0,
			step: 0,
			time: 0,
			subCalls: [],
			args: PartialArguments.EMPTY,
		};
		const html = renderToStaticMarkup(createElement(Component, { block }));
		assert.ok(html.includes(name));
	}
});

void test("media views observe streaming prompt updates and settled arguments", () => {
	for (const [Component, name] of [
		[ImageGenerateToolview, "image_generate"],
		[VideoGenerateToolview, "video_generate"],
	] as const) {
		const args = new PartialArguments();
		const block = {
			phase: "preparing" as const,
			callId: "media-call",
			name,
			turn: 0,
			step: 0,
			time: 0,
			subCalls: [],
			args,
		};
		const render = () =>
			renderToStaticMarkup(createElement(Component, { block }));
		assert.match(render(), new RegExp(name));
		args.append('{"prompt":"Hello');
		assert.equal(args.refresh(), true);
		assert.match(render(), /Hello/);
		args.append(' world","referenceImages":[{},{}]}');
		assert.equal(args.refresh(), true);
		assert.match(render(), /Hello world/);
		if (name === "image_generate") {
			assert.match(render(), /\(2 ref\)/);
		}
		const settled = {
			kind: "tool-result" as const,
			seq: 1,
			time: 0,
			callId: "media-call",
			name,
			args: PartialArguments.fromObject({
				prompt: "Finished",
				referenceImages: [{}, {}],
			}),
			call: null,
			callTime: null,
			content: [],
			subCalls: [],
			isError: false,
		};
		const restored = renderToStaticMarkup(
			createElement(Component, { block: settled }),
		);
		assert.match(restored, /Finished/);
		if (name === "image_generate") {
			assert.match(restored, /\(2 ref\)/);
		}
	}
});

void test("media views display only the first raw line when the argument view has no prompt", () => {
	for (const [Component, name] of [
		[ImageGenerateToolview, "image_generate"],
		[VideoGenerateToolview, "video_generate"],
	] as const) {
		const block: ToolCallBlock = {
			phase: "start",
			callId: "media-call",
			name,
			turn: 0,
			step: 0,
			time: 0,
			subCalls: [],
			args: PartialArguments.EMPTY,
			argsRaw: "invalid raw\nsecond line",
		};
		const html = renderToStaticMarkup(createElement(Component, { block }));
		assert.match(html, /invalid raw/);
		assert.doesNotMatch(html, /second line/);
	}
});

const windows: UsageWindow[] = Array.from({ length: 60 }, (_, i) => ({
	kind: "other",
	scope: `gemini-model-${i}`,
	usedPercent: i,
}));

function display(
	provider: ProviderUsageDisplay["provider"] = "antigravity",
	values = windows,
): ProviderUsageDisplay {
	return {
		provider,
		name: provider === "antigravity" ? "Antigravity" : "Codex",
		accounts: [{ key: "default", isDefault: true, windows: values }],
	};
}

void test("Codex exhaustion notice renders localized credits and reset guidance only for all displayed exhausted accounts", () => {
	const d = display("codex", [{ kind: "weekly", usedPercent: 100 }]);
	d.accounts.push({
		key: "second",
		isDefault: false,
		windows: [{ kind: "session", usedPercent: 105 }],
	});
	for (const dictionary of [en, zh, ja]) {
		const translate = (key: keyof typeof en) => dictionary[key];
		const render = () =>
			renderToStaticMarkup(
				createElement(CodexExhaustionNotice, { display: d, translate }),
			);
		assert.match(render(), /role="status"/);
		assert.ok(render().includes(dictionary.usageBadgeAllCodexExhausted));
		defined(d.accounts[0], "account 0 is missing").usage = {
			supported: true,
			credits: { hasCredits: true, unlimited: false, balance: "12.5" },
		};
		assert.ok(render().includes(dictionary.usageBadgeCodexCreditsFallback));
		assert.ok(!render().includes(dictionary.usageBadgeAllCodexExhausted));
		defined(d.accounts[0], "account 0 is missing").usage = {
			supported: true,
			credits: { hasCredits: true, unlimited: false, balance: "0" },
		};
		assert.ok(render().includes(dictionary.usageBadgeAllCodexExhausted));
		delete d.accounts[0]?.usage;
		const secondWindow = d.accounts[1]?.windows[0];
		assert.ok(secondWindow);
		secondWindow.usedPercent = 99.99;
		assert.equal(render(), "", "do not treat rounded 100% as exhaustion");
		secondWindow.usedPercent = Infinity;
		assert.equal(
			render(),
			"",
			"non-finite telemetry is unknown, not exhaustion",
		);
		defined(d.accounts[1], "account 1 is missing").windows = [];
		assert.equal(render(), "", "unknown usage is not known exhaustion");
		defined(d.accounts[1], "account 1 is missing").windows = [
			{ kind: "session", usedPercent: 105 },
		];
	}
	assert.equal(
		renderToStaticMarkup(
			createElement(CodexExhaustionNotice, {
				display: display("claude", [{ kind: "weekly", usedPercent: 100 }]),
				translate: (key) => en[key],
			}),
		),
		"",
	);
});

void test("native shared account panel follows used/remaining quota display mode despite an Argon-only whitelist", () => {
	const shared: UsageWindow[] = [
		{ kind: "weekly", scope: "Gemini Models", usedPercent: 27 },
		{ kind: "session", scope: "Gemini Models", usedPercent: 7 },
		{ kind: "weekly", scope: "Claude and GPT models", usedPercent: 77 },
		{ kind: "session", scope: "Claude and GPT models", usedPercent: 0 },
	];
	const filtered = visibleUsageWindows("antigravity", shared, [
		"gemini-4-argon-high",
	]);
	assert.deepEqual(
		filtered,
		shared,
		"model visibility does not hide account-wide shared quotas",
	);
	for (const dictionary of [en, zh, ja]) {
		const translate = (
			key: keyof typeof en,
			params?: Record<string, unknown>,
		) => interpolate(dictionary[key], params);
		const usedHtml = renderToStaticMarkup(
			createElement(AccountWindows, {
				windows: filtered,
				mode: "used",
				model: "gemini-4-argon",
				provider: "antigravity",
				translate,
			}),
		);
		assert.equal((usedHtml.match(/role="progressbar"/g) ?? []).length, 4);
		for (const percent of [27, 7, 77, 0]) {
			assert.ok(usedHtml.includes(translate("quotaUsedPercent", { percent })));
		}
		assert.ok(
			!usedHtml.includes("gemini-4-argon-") && !usedHtml.includes("<details"),
		);
		assert.equal(
			compactSegment(
				display("antigravity", shared),
				"gemini-4-argon",
				translate,
				"used",
			),
			`Antigravity · ${translate("quotaUsedPercent", { percent: 7 })} / ${translate("quotaUsedPercent", { percent: 27 })}`,
			"the pill keeps two percentages, session window first, and no account or window label",
		);

		const remainingHtml = renderToStaticMarkup(
			createElement(AccountWindows, {
				windows: filtered,
				model: "gemini-4-argon",
				provider: "antigravity",
				translate,
				mode: "remaining",
			}),
		);
		for (const percent of [73, 93, 23, 100]) {
			assert.ok(
				remainingHtml.includes(translate("quotaRemainingPercent", { percent })),
			);
		}
		assert.equal(
			compactSegment(
				display("antigravity", shared),
				"gemini-4-argon",
				translate,
				"remaining",
			),
			`Antigravity · ${translate("quotaRemainingPercent", { percent: 93 })} / ${translate("quotaRemainingPercent", { percent: 73 })}`,
		);
	}
});

void test("loaded Antigravity quotas stay hidden until the current model is known", async (t) => {
	const { container, render } = setupDom(t);
	if (typeof MutationObserver === "undefined") {
		globalThis.MutationObserver = window.MutationObserver;
		t.after(() => {
			Reflect.deleteProperty(globalThis, "MutationObserver");
		});
	}
	const antigravity = {
		busy: false,
		accounts: [{ key: "a1", isDefault: true }],
	};
	const rpc = {
		call: async (_channel: string, method: string) => ({
			ok: true,
			value:
				method === "subscriptions-auth.status"
					? { providers: { antigravity } }
					: { supported: true, windows },
		}),
	} as SubscriptionUsageBadgeInjected["rpc"];
	const model = Promise.withResolvers<{ provider: string; model: string }>();
	await render(
		createElement(SubscriptionUsageBadge, {
			rpc,
			currentModel: () => model.promise,
		} as SubscriptionUsageBadgeProps),
	);
	assert.ok(!container.querySelector("button"));
	await act(async () => {
		model.resolve({ provider: "antigravity", model: "gemini-model-59" });
	});
	assert.equal(
		container.querySelector("button")?.textContent,
		"Antigravity · 59% used",
	);
});

void test("Antigravity compact readout selects exact current model, not the entire catalog", () => {
	const d = display("antigravity", [
		...windows,
		{ kind: "weekly", scope: "gemini-model-59", usedPercent: 81 },
	]);
	assert.equal(
		compactSegment(d, "gemini-model-59", fallbackTranslate, "used"),
		"Antigravity · 81% used / 59% used",
	);
	assert.equal(
		compactSegment(d, "missing", fallbackTranslate, "used"),
		"Antigravity · Current model quota unavailable",
	);
	assert.ok(
		compactSegment(d, "gemini-model-1", fallbackTranslate, "used").length < 90,
	);
});

void test("the compact readout drops window labels, freshness, overflow and credits", () => {
	const d = display("codex", [
		{ kind: "session", usedPercent: 13 },
		{ kind: "weekly", usedPercent: 25 },
	]);
	defined(d.accounts[0], "account 0 is missing").usage = {
		supported: true,
		stale: true,
		fetchedAt: 1,
		credits: { hasCredits: true, unlimited: false, balance: "12.5" },
	};
	const label = compactSegment(d, "gpt-test", fallbackTranslate, "used");
	assert.equal(label, "Codex · 13% used / 25% used");
	assert.doesNotMatch(label, /Default account|Listed account|stale|credits|\+/);
	assert.ok(
		compactSegment(display("codex"), "gpt-test", fallbackTranslate, "used")
			.length < 40,
		"a long catalogue never widens the pill",
	);
});

void test("compact summary counts signed-in accounts without aggregating their percentages", () => {
	const d = display("codex", [
		{ kind: "session", usedPercent: 13 },
		{ kind: "weekly", usedPercent: 25 },
	]);
	d.accounts.unshift({
		key: "other",
		isDefault: false,
		windows: [{ kind: "session", usedPercent: 99 }],
	});
	assert.equal(
		compactSegment(d, "gpt-test", fallbackTranslate, "used"),
		"Codex · 2 signed-in accounts",
	);
	assert.equal(
		compactSegment(
			display("codex", [
				{ kind: "session", usedPercent: 13 },
				{ kind: "weekly", usedPercent: 25 },
				{ kind: "weekly", usedPercent: 40 },
			]),
			"gpt-test",
			fallbackTranslate,
			"used",
		),
		"Codex · 13% used / 25% used",
		"extra windows are counted in the dialog, never on the pill",
	);
});

void test("enabledBadgeRoster skips disabled Antigravity accounts so the badge neither polls nor displays them", () => {
	const roster = enabledBadgeRoster({
		codex: { busy: false, accounts: [{ key: "c1", isDefault: true }] },
		antigravity: {
			busy: false,
			enabled: false,
			accounts: [{ key: "a1", isDefault: true }],
		},
	});
	assert.deepEqual(roster, [
		{ provider: "codex", account: { key: "c1", isDefault: true } },
	]);
	const enabledRoster = enabledBadgeRoster({
		antigravity: { busy: false, accounts: [{ key: "a1", isDefault: true }] },
	});
	assert.deepEqual(enabledRoster, [
		{ provider: "antigravity", account: { key: "a1", isDefault: true } },
	]);
});

void test("preview promotes current-model windows without losing, merging, or mutating data", () => {
	const original = structuredClone(windows);
	const { shown, hidden } = previewWindows(windows, "gemini-model-59", "codex");
	assert.equal(shown.length, 4);
	assert.equal(hidden.length, 56);
	assert.equal(shown[0]?.scope, "gemini-model-59");
	assert.equal(new Set([...shown, ...hidden]).size, 60);
	assert.deepEqual(windows, original);
	assert.deepEqual(previewWindows([], undefined, "codex"), {
		shown: [],
		hidden: [],
	});
	assert.deepEqual(
		previewWindows(windows.slice(0, 2), undefined, "codex").hidden,
		[],
	);
});

void test("rendered account keeps other windows in a closed native disclosure with localized labels", () => {
	for (const dictionary of [en, zh, ja]) {
		const translate = (
			key: keyof typeof en,
			params?: Record<string, unknown>,
		) => interpolate(dictionary[key], params);
		const html = renderToStaticMarkup(
			createElement(AccountWindows, {
				windows,
				provider: "codex",
				mode: "used",
				model: "gemini-model-59",
				translate,
			}),
		);
		assert.ok(html.includes("<details"));
		assert.ok(!html.includes('open=""'));
		assert.ok(html.includes(translate("usageBadgeMoreWindows", { count: 56 })));
		assert.ok(html.includes(translate("usageBadgeCurrent")));
		assert.ok(html.indexOf("gemini-model-59") < html.indexOf("<details"));
		assert.ok(html.includes("gemini-model-58"));
	}
});

void test("Google dialog previews and disclosure counts only include selected models", () => {
	const filtered = visibleUsageWindows("antigravity", windows, [
		"gemini-model-1",
		"gemini-model-59",
	]);
	const translate = (key: keyof typeof en, params?: Record<string, unknown>) =>
		interpolate(en[key], params);
	const html = renderToStaticMarkup(
		createElement(AccountWindows, {
			windows: filtered,
			mode: "used",
			model: "gemini-model-59",
			provider: "antigravity",
			translate,
		}),
	);
	assert.equal((html.match(/<dt /g) ?? []).length, 2);
	assert.ok(html.includes(translate("usageBadgeMoreWindows", { count: 1 })));
	assert.ok(!html.includes("gemini-model-58"));
	assert.equal(windows.length, 60);
	for (const dictionary of [en, zh, ja]) {
		const empty = renderToStaticMarkup(
			createElement(AccountWindows, {
				windows: [],
				mode: "used",
				model: "gemini-model-59",
				provider: "antigravity",
				translate: (key) => dictionary[key],
			}),
		);
		assert.ok(empty.includes(dictionary.usageNoVisibleModels));
		assert.ok(!empty.includes("<details"));
		assert.ok(!empty.includes("<dt"));
	}
});

void test("provider ordering stays independent from model-window filtering", () => {
	const all = [display("codex"), display()];
	assert.deepEqual(collapsedDisplays(all, "antigravity"), [all[1]]);
	assert.deepEqual(expandedDisplays(all, "antigravity"), [all[1], all[0]]);
	assert.deepEqual(collapsedDisplays(all, undefined), []);
	assert.deepEqual(collapsedDisplays(all, "deepseek"), []);
	assert.deepEqual(collapsedDisplays(all, "grok"), []);
});

void test("a non-subscription model clears the badge instead of keeping the last subscription", () => {
	const codex = { provider: "codex", model: "gpt-test" };
	const anti = { provider: "antigravity", model: "gemini-model-59" };
	const api = { provider: "deepseek", model: "deepseek-chat" };
	assert.equal(retainSubscriptionSelection(undefined, api), undefined);
	assert.equal(retainSubscriptionSelection(undefined, undefined), undefined);
	assert.equal(retainSubscriptionSelection(undefined, codex), codex);
	assert.equal(
		retainSubscriptionSelection(codex, api),
		undefined,
		"an API model drops the pill",
	);
	assert.equal(retainSubscriptionSelection(codex, anti), anti);
	assert.equal(
		retainSubscriptionSelection(anti, api),
		undefined,
		"switching away from a subscription drops the pill",
	);
	assert.equal(
		retainSubscriptionSelection(anti, undefined),
		anti,
		"an unreadable model keeps the pill instead of flickering",
	);
	assert.deepEqual(
		collapsedDisplays(
			[display("codex"), display()],
			retainSubscriptionSelection(anti, api)?.provider,
		).map((d) => d.provider),
		[],
	);
	assert.deepEqual(collapsedDisplays([display("codex")], anti.provider), []);
	assert.deepEqual(
		collapsedDisplays(
			[display("codex"), display("antigravity")],
			retainSubscriptionSelection(anti, undefined)?.provider,
		).map((d) => d.provider),
		["antigravity"],
	);
});

void test("Antigravity previews only the exact current model, retaining all hidden windows", () => {
	const original = structuredClone(windows);
	assert.deepEqual(previewWindows(windows, undefined, "antigravity"), {
		shown: [],
		hidden: windows,
	});
	assert.deepEqual(previewWindows(windows, "missing", "antigravity"), {
		shown: [],
		hidden: windows,
	});
	const current = previewWindows(windows, "gemini-model-59", "antigravity");
	assert.equal(current.shown.length, 1);
	assert.equal(current.shown[0]?.scope, "gemini-model-59");
	assert.equal(current.hidden.length, 59);
	const multiple: UsageWindow[] = [
		...windows,
		{ kind: "weekly", scope: "gemini-model-59", usedPercent: 81 },
		{ kind: "session", scope: "gemini-model-59", usedPercent: 25 },
	];
	const bounded = previewWindows(multiple, "gemini-model-59", "antigravity");
	assert.deepEqual(
		bounded.shown.map((w) => w.usedPercent),
		[59, 81],
	);
	assert.equal(
		new Set([...bounded.shown, ...bounded.hidden]).size,
		multiple.length,
	);
	assert.deepEqual(windows, original);
	for (const provider of ["codex", "grok", "claude"] as const) {
		assert.equal(previewWindows(windows, undefined, provider).shown.length, 4);
	}
});

void test("inactive Antigravity renders every model inside a closed disclosure", () => {
	const translate = (key: keyof typeof en, params?: Record<string, unknown>) =>
		interpolate(en[key], params);
	const html = renderToStaticMarkup(
		createElement(AccountWindows, {
			windows,
			mode: "used",
			model: undefined,
			provider: "antigravity",
			translate,
		}),
	);
	assert.ok(html.indexOf("<details") < html.indexOf("gemini-model-0"));
	assert.ok(html.includes(translate("usageBadgeMoreWindows", { count: 60 })));
	assert.ok(!html.includes('open=""'));
});

void test("model reader observes switches within the same provider and handles missing directories", async () => {
	let model = "one";
	const read = createCurrentModelReader(
		() => ({
			directoryFor: (sessionId) => {
				assert.equal(sessionId, "session");
				return {
					load: async () => ({ current: { provider: "antigravity", model } }),
				};
			},
		}),
		"session",
	);
	assert.deepEqual(await read(), { provider: "antigravity", model: "one" });
	model = "two";
	assert.deepEqual(await read(), { provider: "antigravity", model: "two" });
	assert.equal(
		await createCurrentModelReader(() => undefined, "session")(),
		undefined,
	);
	assert.equal(
		await createCurrentModelReader(
			() => ({
				directoryFor: () => ({ load: async () => ({ current: null }) }),
			}),
			"session",
		)(),
		undefined,
	);
});

void test("Antigravity badge previews variant quota scopes for the grouped current model", () => {
	const windows: UsageWindow[] = [
		{ kind: "other", scope: "claude-opus-5-5-medium", usedPercent: 70 },
		{ kind: "other", scope: "gemini-4-argon-high", usedPercent: 20 },
		{ kind: "weekly", scope: "gemini-4-argon-low", usedPercent: 40 },
	];
	const preview = previewWindows(windows, "gemini-4-argon", "antigravity");
	assert.deepEqual(preview.shown, windows.slice(1));
	assert.deepEqual(preview.hidden, [windows[0]]);
});

void test("the compact readout keeps the percentage mode and unknown values, and leaves source detail to the dialog", () => {
	const d = display("claude", [
		{ kind: "weekly", scope: "Opus", usedPercent: 28 },
	]);
	d.name = "Claude";
	defined(d.accounts[0], "account 0 is missing").isDefault = false;
	defined(d.accounts[0], "account 0 is missing").usage = {
		supported: true,
		stale: true,
		fetchedAt: 1,
	};
	assert.equal(
		compactSegment(d, "claude-opus", fallbackTranslate, "remaining"),
		"Claude · 72% remaining",
	);
	const firstWindow = d.accounts[0]?.windows[0];
	assert.ok(firstWindow);
	firstWindow.usedPercent = NaN;
	assert.equal(
		compactSegment(d, "claude-opus", fallbackTranslate, "remaining"),
		"Claude · Unknown quota",
	);
	assert.doesNotMatch(
		compactSegment(d, "claude-opus", fallbackTranslate, "remaining"),
		/100%/,
	);
	d.accounts.push({ key: "unknown", isDefault: false, windows: [] });
	assert.match(
		compactSegment(d, "claude-opus", fallbackTranslate, "used"),
		/2 signed-in accounts/,
	);
	assert.doesNotMatch(
		compactSegment(d, "claude-opus", fallbackTranslate, "used"),
		/%/,
	);
});

import type { TestContext } from "node:test";
import { Window } from "happy-dom";
import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";

/**
 * 描画前にビューポートや保存領域を設定する場合は、初回描画を呼び出し側に委ねる
 *
 * @param ctx - 終了時にグローバルを復元するテスト
 * @returns 描画先と再描画操作
 */
export function setupDom(ctx: TestContext) {
	const browser = new Window();
	const globals = {
		window: browser,
		document: browser.document,
		Event: browser.Event,
		StorageEvent: browser.StorageEvent,
		ResizeObserver: browser.ResizeObserver,
		HTMLElement: browser.HTMLElement,
		IS_REACT_ACT_ENVIRONMENT: true,
	};
	const restore: Array<() => void> = [];
	for (const [key, value] of Object.entries(globals)) {
		const previous = Object.getOwnPropertyDescriptor(globalThis, key);
		Object.defineProperty(globalThis, key, { configurable: true, value });
		restore.push(() => {
			if (previous) {
				Object.defineProperty(globalThis, key, previous);
			} else {
				Reflect.deleteProperty(globalThis, key);
			}
		});
	}
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	ctx.after(async () => {
		try {
			await act(async () => root.unmount());
		} finally {
			for (const reset of restore) {
				reset();
			}
			await browser.happyDOM.close();
		}
	});
	return {
		container,
		render: async (element: ReactElement | null) => {
			await act(async () => root.render(element));
		},
	};
}

/**
 * 静的マークアップではイベントハンドラーを検証できないため実際にマウントする
 *
 * @param ctx - マウント期間を管理するテスト
 * @param element - 操作する画面
 * @returns マウント先
 */
export async function mount(ctx: TestContext, element: ReactElement) {
	const dom = setupDom(ctx);
	await dom.render(element);
	return dom.container;
}

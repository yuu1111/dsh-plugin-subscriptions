import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement } from "react";
import { useBadgePosition } from "../../src/client/hooks/use-badge-position.js";
import { setupDom } from "../support/dom.js";

function Position({
	anchor,
	panel,
}: {
	anchor: { current: HTMLElement };
	panel: { current: HTMLElement };
}) {
	const position = useBadgePosition(true, anchor, panel, 8, 12);
	return (
		position && createElement("output", null, position.left, ",", position.top)
	);
}

void test("badge panel prefers above and clamps to viewport edges on resize and scroll", async (t) => {
	const { container, render } = setupDom(t);
	const anchor = { current: document.createElement("button") };
	const panel = { current: document.createElement("div") };
	let rect = new window.DOMRect(100, 400, 30, 20);
	let size = new window.DOMRect(0, 0, 300, 200);
	t.mock.method(anchor.current, "getBoundingClientRect", () => rect);
	t.mock.method(panel.current, "getBoundingClientRect", () => size);
	Object.defineProperties(window, {
		innerWidth: { configurable: true, value: 900 },
		innerHeight: { configurable: true, value: 600 },
	});
	await render(createElement(Position, { anchor, panel }));
	assert.equal(container.textContent, "100,192");
	rect = new window.DOMRect(350, 30, 30, 20);
	Object.defineProperties(window, {
		innerWidth: { value: 400 },
		innerHeight: { value: 300 },
	});
	await act(async () => {
		window.dispatchEvent(new Event("resize"));
	});
	assert.equal(container.textContent, "88,58");
	rect = new window.DOMRect(0, 20, 30, 20);
	size = new window.DOMRect(0, 0, 450, 500);
	await act(async () => {
		window.dispatchEvent(new Event("scroll"));
	});
	assert.equal(container.textContent, "12,12");
	await render(null);
	assert.equal(container.textContent, "");
});

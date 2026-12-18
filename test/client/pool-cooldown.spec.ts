import assert from "node:assert/strict";
import { test } from "node:test";
import { act, type ComponentProps, createElement } from "react";
import { PROVIDERS } from "../../src/client/lib/section/providers.js";
import { SubscriptionsSection } from "../../src/client/pages/SubscriptionsSection.js";
import { mount } from "../support/dom.js";

void test("cooldown shows only confirmed values through a failed save and a late read", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const delayedStatus = Promise.withResolvers<unknown>();
	const rejectedWrite = Promise.withResolvers<unknown>();
	let reads = 0;
	let writes = 0;
	const status = {
		ok: true,
		value: {
			poolCooldown: true,
			providers: Object.fromEntries(
				PROVIDERS.map(({ id }) => [id, { busy: id === "codex", accounts: [] }]),
			),
		},
	};
	const handlers = {
		status: () => (reads++ === 0 ? status : delayedStatus.promise),
		setPoolCooldown: () =>
			writes++ === 0
				? rejectedWrite.promise
				: { ok: true, value: { ok: true, cooldown: false } },
	};
	const rpc = {
		call: async (_channel: string, method: string) => {
			const endpoint = method.split(".").at(-1);
			return endpoint === "status" || endpoint === "setPoolCooldown"
				? handlers[endpoint]()
				: { ok: false, error: { message: "unavailable" } };
		},
	} as NonNullable<ComponentProps<typeof SubscriptionsSection>["rpc"]>;
	const root = await mount(t, createElement(SubscriptionsSection, { rpc }));
	const input = root.querySelector<HTMLInputElement>("input[type=checkbox]");
	assert.ok(input);
	assert.equal(input.checked, true);
	await act(async () => {
		t.mock.timers.tick(3_000);
	});
	assert.ok(reads > 1);
	await act(async () => input.click());
	assert.equal(input.checked, true);
	assert.equal(input.disabled, true);
	await act(async () =>
		rejectedWrite.resolve({ ok: false, error: { message: "disk full" } }),
	);
	assert.equal(input.checked, true);
	assert.match(
		root.querySelector("[role=alert]")?.textContent ?? "",
		/previous setting/i,
	);
	await act(async () => input.click());
	assert.equal(input.checked, false);
	await act(async () => delayedStatus.resolve(status));
	assert.equal(input.checked, false);
});

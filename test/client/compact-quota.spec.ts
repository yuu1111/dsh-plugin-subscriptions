import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CompactQuotaBars } from "../../src/client/components/badge/CompactQuotaBars.js";
import { compactQuotaRows } from "../../src/client/lib/badge/compact-quota.js";
import { fallbackTranslate } from "../../src/client/lib/badge/usage-badge-display.js";
import type { AccountUsageDisplay } from "../../src/client/lib/badge/usage-badge-types.js";

void test("compact quota displays only default shared standard windows, hiding unreliable targets without losing fills", () => {
	const now = Date.UTC(2026, 11, 18);
	const hour = 3_600_000;
	const account: AccountUsageDisplay = {
		key: "main",
		isDefault: true,
		usage: { supported: true },
		windows: [
			{ kind: "weekly", usedPercent: 99, durationMs: 24 * hour },
			{ kind: "session", usedPercent: 98, scope: "model-x" },
			{ kind: "session", usedPercent: 20, resetsAt: now + 2 * hour },
			{ kind: "weekly", usedPercent: 30, resetsAt: now - hour },
		],
	};
	const secondary: AccountUsageDisplay = {
		...account,
		key: "secondary",
		isDefault: false,
		windows: [{ kind: "session", usedPercent: 73 }],
	};
	const render = (
		main: AccountUsageDisplay,
		mode: "used" | "remaining",
		showTarget = true,
	) =>
		renderToStaticMarkup(
			createElement(CompactQuotaBars, {
				rows: compactQuotaRows(
					{ provider: "codex", name: "Codex", accounts: [secondary, main] },
					now,
					showTarget,
				),
				mode,
				t: fallbackTranslate,
			}),
		);
	assert.match(render(account, "used"), /title="5h 20% used · target 60%"/);
	assert.match(
		render(account, "remaining"),
		/title="5h 80% remaining · target 40%"/,
	);
	for (const [data, target] of [
		[account, false],
		[{ ...account, loadFailed: true }, true],
		[{ ...account, usage: { supported: true, staleAt: now } }, true],
	] as const) {
		const markup = render(data, "used", target);
		assert.match(markup, /title="5h 20% used"/);
		assert.match(markup, /title="7d 30% used"/);
		assert.doesNotMatch(markup, /target|98%|99%|73%/);
	}
});

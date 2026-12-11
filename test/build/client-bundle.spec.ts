import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "tsdown";
import configs from "../../tsdown.config.js";

/**
 * サポート対象で最も古いシェル（dsh 0.2.2-rc.5）の静的モジュール一覧
 * `require` はここにある ID だけを受け付ける。一覧にない ID では例外が発生し、
 * クライアントバンドル全体を読み込めない
 */
const SHELL_MODULE_TABLE = new Set([
	"react",
	"react/jsx-runtime",
	"react-dom",
	"react-dom/client",
	"@deepseek-ai/cordis",
	"zod",
	"@tanstack/react-virtual",
	"@deepseek-ai/dsh-client-store",
	"@deepseek-ai/dsh-client-ui-slots",
	"@deepseek-ai/dsh-client-ui-primitives",
	"@deepseek-ai/dsh-client-ui-dockkit",
]);

void test("the client bundle requires only ids the shell module table answers", async () => {
	const client = configs.find((config) => config.name?.endsWith("/client"));
	assert.ok(client, "client build config");
	const outDir = await mkdtemp(join(tmpdir(), "dsh-client-bundle-"));
	try {
		await build({ ...client, config: false, outDir, logLevel: "silent" });
		const bundle = await readFile(join(outDir, "client.js"), "utf8");
		const required = new Set(
			[...bundle.matchAll(/require\(\s*["']([^"']+)["']\s*\)/g)].map(
				(match) => match[1],
			),
		);
		assert.ok(required.size > 0, "the bundle requires its externals");
		const unanswered = [...required].filter(
			(id) => !SHELL_MODULE_TABLE.has(id ?? ""),
		);
		assert.deepEqual(unanswered, []);
	} finally {
		await rm(outDir, { recursive: true, force: true });
	}
});

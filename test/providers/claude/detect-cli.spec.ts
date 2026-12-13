import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import semver from "semver";
import { claudeCliVersionFloor } from "../../../src/providers/claude/cli-identity.js";
import { CLAUDE_BETA_FALLBACK } from "../../../src/providers/claude/constants.js";

void test("Claude Code reports a silent, model-compatible fallback without a CLI on PATH", (t) => {
	const logs = (["debug", "warn", "error"] as const).map((level) =>
		t.mock.method(console, level),
	);
	const original = process.env.PATH;
	try {
		process.env.PATH = "";
		const { version, source } = claudeCliVersionFloor();
		assert.equal(source, "fallback");
		assert.match(version, /^\d+\.\d+\.\d+$/);
		assert.ok(semver.gte(version, "2.1.251"));
		for (const log of logs) {
			assert.equal(log.mock.callCount(), 0);
		}
	} finally {
		process.env.PATH = original;
	}
});

void test("Claude Code uses a newer CLI resolved on PATH", () => {
	const bin = join(
		mkdtempSync(join(tmpdir(), "claude-probe-")),
		process.platform === "win32" ? "claude.cmd" : "claude",
	);
	const reported = "9.9.9";
	writeFileSync(
		bin,
		process.platform === "win32"
			? `@echo off\r\necho ${reported} (Claude Code)\r\n`
			: `#!/bin/sh\necho "${reported} (Claude Code)"\n`,
		{ mode: 0o755 },
	);
	const original = process.env.PATH;
	try {
		process.env.PATH = dirname(bin);
		assert.deepEqual(claudeCliVersionFloor(), {
			version: reported,
			source: "local",
		});
	} finally {
		process.env.PATH = original;
		rmSync(dirname(bin), { recursive: true, force: true });
	}
});

const EXPECTED_FLAGS = [
	"claude-code-20250219",
	"oauth-2025-04-20",
	"interleaved-thinking-2025-05-14",
	"context-management-2025-06-27",
	"effort-2025-11-24",
	"compact-2026-01-12",
	"files-api-2025-04-14",
];

void test("CLAUDE_BETA_FALLBACK is a well-formed comma-separated flag list", () => {
	assert.ok(CLAUDE_BETA_FALLBACK.length > 0, "must not be empty");
	assert.ok(
		!CLAUDE_BETA_FALLBACK.startsWith(",") &&
			!CLAUDE_BETA_FALLBACK.endsWith(","),
		"no leading/trailing commas",
	);
	for (const flag of CLAUDE_BETA_FALLBACK.split(",")) {
		assert.match(
			flag,
			/^[a-z][\w-]+-\d{4}-?\d{2}-?\d{2}$/,
			`malformed flag: "${flag}"`,
		);
	}
});

void test("CLAUDE_BETA_FALLBACK contains exactly the live-verified flag set", () => {
	const flags = CLAUDE_BETA_FALLBACK.split(",");
	for (const expected of EXPECTED_FLAGS) {
		assert.ok(flags.includes(expected), `missing expected flag: ${expected}`);
	}
	assert.equal(
		flags.length,
		EXPECTED_FLAGS.length,
		`expected ${EXPECTED_FLAGS.length} flags, got ${flags.length}`,
	);
});

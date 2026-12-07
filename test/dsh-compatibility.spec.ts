import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import semver from "semver";
import { defined } from "../src/core/defined.js";

const require = createRequire(import.meta.url);
const manifest = require("dsh-plugin-subscriptions/package.json") as {
	peerDependencies: Record<string, string>;
	engines?: { dsh?: string };
};
const peers = Object.entries(manifest.peerDependencies).filter(
	([name]) =>
		name === "@deepseek-ai/dsh" || name.startsWith("@deepseek-ai/dsh-"),
);

void test("all DSH peers share one minimum-only range without an engines override", () => {
	assert.deepEqual(peers.map(([name]) => name).sort(), [
		"@deepseek-ai/dsh-attachment",
		"@deepseek-ai/dsh-home-paths",
		"@deepseek-ai/dsh-llm",
		"@deepseek-ai/dsh-tools",
		"@deepseek-ai/dsh-web",
	]);
	assert.equal(
		manifest.engines?.dsh,
		undefined,
		"an engines.dsh override requires testing that host admission range too",
	);
	for (const [name, range] of peers) {
		assert.equal(range, ">=0.2.2-0", name);
	}
});

void test("Cordis and Schemastery peers admit their prereleases", () => {
	assert.ok(
		semver.satisfies(
			"4.1.0",
			defined(
				manifest.peerDependencies["@deepseek-ai/cordis"],
				"manifest.peerDependencies['@deepseek-ai/ is missing",
			),
		),
	);
	assert.ok(
		semver.satisfies(
			"4.2.0-alpha.1",
			defined(
				manifest.peerDependencies["@deepseek-ai/cordis"],
				"manifest.peerDependencies['@deepseek-ai/ is missing",
			),
			{ includePrerelease: true },
		),
	);
	assert.ok(
		semver.satisfies(
			"3.19.0",
			defined(
				manifest.peerDependencies["@deepseek-ai/schemastery"],
				"manifest.peerDependencies['@deepseek-ai/ is missing",
			),
		),
	);
	assert.ok(
		semver.satisfies(
			"3.20.0-alpha.1",
			defined(
				manifest.peerDependencies["@deepseek-ai/schemastery"],
				"manifest.peerDependencies['@deepseek-ai/ is missing",
			),
			{ includePrerelease: true },
		),
	);
});

// DSH app-boot sets includePrerelease while npm/pnpm do not, so exercise both evaluators.
for (const includePrerelease of [false, true]) {
	const mode = includePrerelease ? "DSH" : "npm";
	const options = { includePrerelease };

	void test(`${mode}: admits 0.2.2 prereleases and every later stable release`, () => {
		for (const version of [
			"0.2.2-0",
			"0.2.2-rc.3",
			"0.2.2",
			"0.2.3",
			"0.3.0",
			"1.0.0",
		]) {
			for (const [name, range] of peers) {
				assert.equal(
					semver.satisfies(version, range, options),
					true,
					`${name}: ${version}`,
				);
			}
		}
	});

	void test(`${mode}: later prereleases are admitted only by the DSH evaluator`, () => {
		for (const [name, range] of peers) {
			assert.equal(
				semver.satisfies("0.2.3-alpha.4", range, options),
				includePrerelease,
				name,
			);
		}
	});

	void test(`${mode}: rejects versions below 0.2.2`, () => {
		for (const version of ["0.1.7", "0.2.0", "0.2.1", "0.2.1-rc.5"]) {
			for (const [name, range] of peers) {
				assert.equal(
					semver.satisfies(version, range, options),
					false,
					`${name}: ${version}`,
				);
			}
		}
	});
}

import { execFileSync } from "node:child_process";
import type { CliVersion } from "../base/npm-cli-version.js";
import { compareVersions } from "../base/npm-cli-version.js";

/**
 * The subscription endpoint only serves requests presenting as Claude Code,
 * so these headers impersonate the CLI; the harness attribution user-agent
 * cannot be sent here (one user-agent slot, and the CLI's wins). The endpoint
 * also gates new models on the CLI version, so the version normally comes
 * from npm (`ClaudeCliVersionCache`); this is only the offline floor.
 */
export const CLAUDE_CLI_FALLBACK_VERSION = "2.1.283";

/**
 * Candidate invocations, in order of preference. Windows npm installs expose
 * Claude Code as a `.cmd` shim, which must run through a shell.
 */
const CLAUDE_VERSION_PROBES: readonly (readonly [
	string,
	readonly string[],
	{ shell?: boolean },
])[] =
	process.platform === "win32"
		? [
				["claude --version", [], { shell: true }],
				["claude.cmd --version", [], { shell: true }],
			]
		: [["claude", ["--version"], {}]];

/**
 * ローカルの Claude Code のバージョンを検出する
 *
 * @returns 検出したバージョン(見つからなければフォールバック)
 */
export function detectClaudeVersion(): string {
	for (const [command, args, options] of CLAUDE_VERSION_PROBES) {
		try {
			const raw = execFileSync(command, [...args], {
				timeout: 10_000,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
				...options,
			});
			const version = raw.match(/(\d+\.\d+\.\d+)/)?.[1];
			if (version !== undefined) {
				return version;
			}
		} catch {
			// Expected when Claude Code is absent; silently fall back to the floor.
		}
	}
	return CLAUDE_CLI_FALLBACK_VERSION;
}

/**
 * The lowest version to present: the local CLI or the bundled fallback,
 * whichever is newer. An outdated local install must not pin requests to a
 * version the endpoint already rejects for new models.
 *
 * @param detect - local CLI probe (injectable for tests).
 * @returns 提示するバージョンとその出どころ
 */
export function claudeCliVersionFloor(
	detect: () => string = detectClaudeVersion,
): CliVersion {
	const local = detect();
	return compareVersions(local, CLAUDE_CLI_FALLBACK_VERSION) > 0
		? { version: local, source: "local" }
		: { version: CLAUDE_CLI_FALLBACK_VERSION, source: "fallback" };
}

/**
 * The User-Agent Claude Code sends at `version`.
 *
 * @param version - Claude Code のバージョン
 * @returns User-Agent 文字列
 */
export function claudeCliUserAgent(version: string): string {
	return `claude-cli/${version} (external, cli)`;
}

// Lazy + memoized: the floor shells out to `claude --version`, so this must
// not run at module-evaluation time (it would fire for every consumer of this
// module regardless of whether Claude is a configured provider). Used when no
// npm-backed resolver is wired in.
let localCliVersion: string | undefined;

/**
 * ローカルの Claude Code バージョンを初回だけ検出して使い回す
 *
 * @returns 検出したバージョン
 */
export async function localClaudeCliVersion(): Promise<string> {
	localCliVersion ??= claudeCliVersionFloor().version;
	return localCliVersion;
}

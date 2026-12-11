import { execFileSync } from "node:child_process";
import type { CliVersion } from "../base/npm-cli-version.js";
import { compareVersions } from "../base/npm-cli-version.js";

/**
 * サブスクリプションのエンドポイントは Claude Code を名乗るリクエストだけを受け付けるため、
 * ヘッダーには CLI の識別情報を使う
 *
 * User-Agent の枠は 1 つしかなく、CLI 側を優先するため、
 * ここではハーネスを示す User-Agent は送れない
 *
 * 新しいモデルを利用できるかどうかも CLI の
 * バージョンで決まるため、通常は npm から取得する（`ClaudeCliVersionCache`）
 * この値はオフライン時の下限としてのみ使う
 */
export const CLAUDE_CLI_FALLBACK_VERSION = "2.1.283";

/**
 * 優先順に並べた起動方法の候補
 *
 * Windows で npm から Claude Code をインストールすると
 * `.cmd` ラッパーが置かれるため、シェル経由で起動する必要がある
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
 * 提示する最低バージョン
 *
 * ローカルの CLI と同梱のフォールバック値のうち、新しい方を使う
 * ローカルに古い CLI があっても、新しいモデルへのアクセスをエンドポイントがすでに拒む
 * バージョンに固定しない
 *
 * @param detect - ローカル CLI の検出関数（テストで差し替え可能）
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
 * バージョン `version` の Claude Code が送る User-Agent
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

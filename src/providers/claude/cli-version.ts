import { NpmCliVersionCache } from "../base/npm-cli-version.js";
import { claudeCliVersionFloor } from "./cli-identity.js";

/**
 * 公開メタデータ専用
 */
const CLAUDE_CLI_VERSION_URL =
	"https://registry.npmjs.org/@anthropic-ai%2fclaude-code/latest";

/**
 * Claude Code の最新リリースを必要になった時点で調べ、結果をプラグイン内で共有する
 */
export class ClaudeCliVersionCache extends NpmCliVersionCache {
	constructor() {
		super({
			url: CLAUDE_CLI_VERSION_URL,
			label: "Claude Code",
			floor: claudeCliVersionFloor,
		});
	}
}

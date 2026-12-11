import type { FetchFn } from "../../core/async.js";
import { NpmCliVersionCache } from "../base/npm-cli-version.js";
import { claudeCliVersionFloor } from "./cli-identity.js";

/**
 * 公開メタデータ専用
 *
 * このエンドポイントにはサブスクリプションの認証情報を送らない
 * `stable` ではなく `latest` を参照する
 *
 * 新しいモデルに必要なバージョンが `stable` に届くまで、
 * 約 1 週間かかるため
 */
export const CLAUDE_CLI_VERSION_URL =
	"https://registry.npmjs.org/@anthropic-ai%2fclaude-code/latest";

/**
 * Claude Code の最新リリースを必要になった時点で調べ、結果をプラグイン内で共有する
 * バージョンはローカル CLI と同梱のフォールバック値のどちらも下回らない
 */
export class ClaudeCliVersionCache extends NpmCliVersionCache {
	constructor(
		fetchFn?: FetchFn,
		now?: () => number,
		timeoutMs?: number,
		detect?: () => string,
	) {
		super({
			url: CLAUDE_CLI_VERSION_URL,
			label: "Claude Code",
			floor: () => claudeCliVersionFloor(detect),
			...(fetchFn === undefined ? {} : { fetchFn }),
			...(now === undefined ? {} : { now }),
			...(timeoutMs === undefined ? {} : { timeoutMs }),
		});
	}
}

import type { FetchFn } from "../../core/async.js";
import { NpmCliVersionCache } from "../base/npm-cli-version.js";
import { CODEX_CLIENT_VERSION } from "./constants.js";

/**
 * 公開メタデータ専用
 *
 * このエンドポイントにはサブスクリプションの認証情報を送らない
 */
export const CODEX_VERSION_URL =
	"https://registry.npmjs.org/@openai%2fcodex/latest";

/**
 * 公式 CLI の安定版バージョンを必要になった時点で調べ、結果をプラグイン内で共有する
 */
export class CodexClientVersionCache extends NpmCliVersionCache {
	constructor(fetchFn?: FetchFn, now?: () => number, timeoutMs?: number) {
		super({
			url: CODEX_VERSION_URL,
			label: "Codex",
			floor: () => ({ version: CODEX_CLIENT_VERSION, source: "fallback" }),
			...(fetchFn === undefined ? {} : { fetchFn }),
			...(now === undefined ? {} : { now }),
			...(timeoutMs === undefined ? {} : { timeoutMs }),
		});
	}
}

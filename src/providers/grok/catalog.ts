import { attributionHeaders, errorChain } from "@deepseek-ai/dsh-llm";
import type { GrokSession } from "../../auth/session-types.js";
import type { FetchFn } from "../../core/async.js";
import { proxiedFetch } from "../../core/http.js";
import { isRecord } from "../../core/is-record.js";
import { oauthEndpointError } from "../../core/oauth-error.js";
import { isDiscoveryAborted } from "../base/catalog-cache.js";
import type { DiscoveredModel } from "../base/models.js";
import type { GrokCliModelMeta } from "./cli-catalog.js";
import { fetchGrokCliCatalog } from "./cli-catalog.js";
import { GROK_MODELS_URL } from "./constants.js";

/**
 * /v1/models には、チャットに対応しない生成モデル（grok-imagine-image*、grok-imagine-video*）と
 * 埋め込みモデルも含まれる
 *
 * これらはモデル選択欄に出さない
 *
 * ID の部分文字列で判定し、
 * 実際のカタログで grok-build-0.1 と grok-4 ファミリーが通過することを確認済み
 */
function isChatModel(id: string): boolean {
	return !/imagine|image-|video|embed/i.test(id);
}

/**
 * 以前に検出したモデルから引き継ぐ CLI 由来のフィールド
 * @param prior - この ID で最後に取得できたエントリー（あれば）
 * @returns CLI カタログで補えない場合に使う補足情報
 */
function grokPriorMeta(prior: DiscoveredModel | undefined): GrokCliModelMeta {
	if (prior === undefined) {
		return {};
	}
	return {
		...(prior.name.length > 0 ? { name: prior.name } : {}),
		...(prior.description === undefined
			? {}
			: { description: prior.description }),
		...(prior.contextWindow === undefined
			? {}
			: { contextWindow: prior.contextWindow }),
		...(prior.contextWindowOptions === undefined
			? {}
			: { contextWindowOptions: [...prior.contextWindowOptions] }),
		...(prior.reasoning === undefined ? {} : { reasoning: prior.reasoning }),
	};
}

/**
 * /v1/models の応答から、チャット可能なモデルを重複なく取り出す
 *
 * @param data - 応答の data 配列
 * @param cliCatalog - CLI カタログのメタデータ、取得できなければ undefined
 * @param previousById - 前回検出したモデル、なければ undefined
 * @returns 検出したチャットモデル
 */
function discoverChatModels(
	data: readonly unknown[],
	cliCatalog: ReadonlyMap<string, GrokCliModelMeta> | undefined,
	previousById: ReadonlyMap<string, DiscoveredModel> | undefined,
): DiscoveredModel[] {
	const seen = new Set<string>();
	const discovered: DiscoveredModel[] = [];
	for (const entry of data) {
		if (
			!isRecord(entry) ||
			typeof entry.id !== "string" ||
			entry.id.length === 0 ||
			seen.has(entry.id) ||
			!isChatModel(entry.id)
		) {
			continue;
		}
		seen.add(entry.id);
		const cli = cliCatalog?.get(entry.id);
		discovered.push({
			id: entry.id,
			name: entry.id,
			...(cli ?? grokPriorMeta(previousById?.get(entry.id))),
		});
	}
	return discovered;
}

/**
 * 最新の Grok モデル一覧を取得し、CLI カタログのモデル別メタデータ
 * （表示名、コンテキストウィンドウ、推論強度）で補う
 *
 * どのモデルが存在するかは api.x.ai の一覧を正とする
 * CLI カタログは補足にのみ使うため、取得に失敗してもモデル検出は止めず、一覧だけを使う
 * 補足情報が得られない場合は、最後に取得できた機能情報を引き継ぐ
 *
 * これにより CLI カタログの一時的な障害で、
 * セッションで選択済みの推論強度が失われることを防ぐ
 *
 * @param session - 保存済みのセッション（ここでは更新せず、そのまま使う）
 * @param fetchFn - fetch の実装（テストで差し替え可能）
 * @param onWarn - CLI カタログの取得に失敗したときの警告の通知先
 * @param previous - CLI カタログを取得できない場合や該当モデルがない場合に、補足情報の引き継ぎに使う直近のカタログ
 * @param signal - 呼び出し元の中断シグナル（プール構築のタイムアウト）
 * @returns エンドポイントの応答順に並べた検出済みチャットモデル
 */
export async function fetchGrokModels(
	session: GrokSession,
	fetchFn: FetchFn = proxiedFetch,
	onWarn?: (message: string) => void,
	previous?: readonly DiscoveredModel[],
	signal?: AbortSignal,
): Promise<DiscoveredModel[]> {
	const previousById =
		previous === undefined || previous.length === 0
			? undefined
			: new Map(previous.map((model) => [model.id, model]));
	const [response, cliCatalog] = await Promise.all([
		fetchFn(GROK_MODELS_URL, {
			headers: {
				authorization: `Bearer ${session.accessToken}`,
				accept: "application/json",
				...attributionHeaders(),
			},
			...(signal === undefined ? {} : { signal }),
		}),
		fetchGrokCliCatalog(session, fetchFn, signal).catch((error: unknown) => {
			if (isDiscoveryAborted(error, signal)) {
				throw error;
			}
			onWarn?.(
				previousById === undefined
					? `grok CLI catalog fetch failed; reasoning efforts are unavailable (${errorChain(error)})`
					: `grok CLI catalog fetch failed; keeping last-known reasoning efforts (${errorChain(error)})`,
			);
			return undefined;
		}),
	]);
	if (!response.ok) {
		throw await oauthEndpointError(response, "grok models");
	}
	const payload: unknown = await response.json();
	if (!isRecord(payload) || !Array.isArray(payload.data)) {
		throw new Error("grok models endpoint returned no data array");
	}
	const discovered = discoverChatModels(payload.data, cliCatalog, previousById);
	// An empty catalog from a 200 response is treated as a discovery failure so
	// the adapter falls back to the static catalog instead of vanishing from
	// the picker.
	if (discovered.length === 0) {
		throw new Error("grok models endpoint returned an empty catalog");
	}
	return discovered;
}

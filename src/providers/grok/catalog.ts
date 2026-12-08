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
 * The /v1/models list also serves generation models that cannot chat
 * (grok-imagine-image*, grok-imagine-video*) and embedding models; the picker
 * must not offer them. Heuristic over the id substring, verified against the
 * live catalog (grok-build-0.1 and the grok-4 family pass).
 */
function isChatModel(id: string): boolean {
	return !/imagine|image-|video|embed/i.test(id);
}

/**
 * CLI-contributed fields carried forward from a previously discovered model.
 * @param prior - the last-known entry for this id, if any.
 * @returns enrichment to apply when the live CLI catalog cannot contribute.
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
 * Fetch the live grok model list, enriched with the CLI catalog's per-model
 * metadata (display name, context window, reasoning efforts). The api.x.ai
 * list stays authoritative for which models exist; the CLI catalog is
 * enrichment only, so its failure degrades to a plain list instead of taking
 * discovery down. When enrichment is missing, last-known capability metadata
 * is carried forward so a transient CLI outage cannot strip efforts a
 * session already selected.
 *
 * @param session - the stored session (used as-is; never refreshed here).
 * @param fetchFn - fetch implementation (injectable for tests).
 * @param onWarn - warning sink for a failed CLI catalog fetch.
 * @param previous - last-known catalog used to keep enrichment when the CLI
 *   catalog is down or omits a model.
 * @param signal - caller cancellation (pool-assembly timeout).
 * @returns discovered chat models in endpoint order.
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

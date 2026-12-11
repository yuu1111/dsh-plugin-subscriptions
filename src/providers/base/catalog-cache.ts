/**
 * モデルカタログをインメモリで保持するキャッシュ
 *
 * 永続化と、認証失敗時にモデル検出を再試行するラッパーを備える
 */

import { LlmError } from "@deepseek-ai/dsh-llm";
import { OAuthEndpointError } from "../../core/oauth-error.js";
import type { DiscoveredModel } from "./models.js";

/**
 * 最後にカタログを取得してからこの時間が経過していなければ、定期更新をスキップする
 */
export const DISCOVERY_TTL_MS = 5 * 60_000;

/**
 * 1 プロバイダーで検出したカタログの永続化スナップショット
 */
export interface CatalogSnapshot {
	at: number;
	models: DiscoveredModel[];
}

/**
 * {@link ModelCatalogCache} の永続化部分（`models.json` ストア）
 */
export interface CatalogPersistence {
	load(): Promise<CatalogSnapshot | undefined>;
	save(snapshot: CatalogSnapshot): Promise<void>;
	clear(): Promise<void>;
}

/**
 * 1 プロバイダーで検出したモデルカタログのキャッシュ
 *
 * TTL は更新する時期だけを決め、キャッシュの内容は削除しない
 * 推論の努力度を選択したセッションでは、対応する能力のメタデータ（推論の努力度）を維持する必要がある
 * 維持しないと、キャッシュの期限が切れた時点で、会話の途中でも `UNSUPPORTED_REASONING_EFFORT` が発生する
 * `get` は最新の情報を待つ
 *
 * ただし、モデル選択やルーティングでキャッシュだけを参照するよう呼び出し元が指定した場合は待たない
 * 自動更新は起動時と 1 時間ごとのジョブが担当する
 *
 * `resolveModel` が使う {@link resolve} は、
 * 最後に取得できたカタログを返し、まだ一度も取得できていない場合に限り、取得を待つ
 * {@link CatalogPersistence} を指定すると、再起動後に前回の取得結果を復元し、以後も取得に成功するたびに保存する
 * トークンを強制更新しても再び 401 が返る場合は、{@link invalidate} を呼び出す必要がある
 */
export class ModelCatalogCache {
	private entry: CatalogSnapshot | undefined;
	private inflight: Promise<DiscoveredModel[]> | undefined;
	private seeded: Promise<void> | undefined;
	private seedDisabled = false;
	private generation = 0;

	constructor(
		private readonly persistence?: CatalogPersistence,
		private readonly ttlMs = DISCOVERY_TTL_MS,
		private readonly onChanged?: () => void,
	) {}

	cached(): readonly DiscoveredModel[] | undefined {
		if (this.entry === undefined || Date.now() - this.entry.at >= this.ttlMs) {
			return undefined;
		}
		return this.entry.models;
	}

	lastKnown(): readonly DiscoveredModel[] | undefined {
		return this.entry?.models;
	}

	private ensureSeeded(): Promise<void> {
		if (this.persistence === undefined) {
			return Promise.resolve();
		}
		this.seeded ??= this.persistence.load().then(
			(snapshot) => {
				if (
					snapshot !== undefined &&
					this.entry === undefined &&
					!this.seedDisabled
				) {
					this.entry = snapshot;
				}
			},
			() => undefined,
		);
		return this.seeded;
	}

	private refresh(
		fetcher: () => Promise<DiscoveredModel[]>,
	): Promise<DiscoveredModel[]> {
		if (this.inflight !== undefined) {
			return this.inflight;
		}
		const gen = this.generation;
		const pending = fetcher()
			.then((models) => {
				if (this.generation !== gen) {
					return models;
				}
				const changed =
					this.entry === undefined ||
					JSON.stringify(this.entry.models) !== JSON.stringify(models);
				const snapshot: CatalogSnapshot = { at: Date.now(), models };
				this.entry = snapshot;
				void this.persistence?.save(snapshot).catch(() => undefined);
				if (changed) {
					this.onChanged?.();
				}
				return models;
			})
			.finally(() => {
				if (this.generation === gen) {
					this.inflight = undefined;
				}
			});
		this.inflight = pending;
		return pending;
	}

	async get(
		fetcher: () => Promise<DiscoveredModel[]>,
		preferCached = false,
	): Promise<readonly DiscoveredModel[]> {
		await this.ensureSeeded();
		const fresh = this.cached();
		if (fresh !== undefined) {
			return fresh;
		}
		if (preferCached && this.entry !== undefined) {
			return this.entry.models;
		}
		return this.refresh(fetcher);
	}

	async resolve(
		fetcher: () => Promise<DiscoveredModel[]>,
	): Promise<readonly DiscoveredModel[] | undefined> {
		await this.ensureSeeded();
		const fresh = this.cached();
		if (fresh !== undefined) {
			return fresh;
		}
		const known = this.entry?.models;
		if (known !== undefined) {
			return known;
		}
		try {
			return await this.refresh(fetcher);
		} catch {
			return undefined;
		}
	}

	invalidate(): void {
		this.generation += 1;
		this.entry = undefined;
		this.inflight = undefined;
		this.seedDisabled = true;
		void this.persistence?.clear().catch(() => undefined);
	}
}

/**
 * 保存済みのログインが使えなくなったために、モデル検出に失敗したかどうかを判定する
 *
 * @param error - 発見時に投げられたエラー
 * @returns 認証情報が無い、または無効なら true
 */
export function isMissingOrInvalidCredential(error: unknown): boolean {
	return (
		error instanceof LlmError &&
		(error.code === "MISSING_CREDENTIAL" || error.code === "INVALID_CREDENTIAL")
	);
}

/**
 * 呼び出し元によるキャンセルかタイムアウトで、モデル検出が中断したかどうかを判定する
 *
 * @param error - 発見時に投げられたエラー
 * @param signal - 呼び出し側の中断シグナル
 * @returns 中断またはタイムアウトなら true
 */
export function isDiscoveryAborted(
	error: unknown,
	signal?: AbortSignal,
): boolean {
	if (signal?.aborted === true) {
		return true;
	}
	return (
		signal !== undefined &&
		error instanceof Error &&
		(error.name === "AbortError" || error.name === "TimeoutError")
	);
}

/**
 * アクセストークンの拒否がモデル検出の失敗原因かどうかを判定する
 * {@link discoverOrRetryAuth} の後で該当するのは、強制更新の直後にもトークンが拒否された場合である
 * サーバー側ではログインが取り消されているが、トークンの更新リクエスト自体には応答があるため、ストアにはセッションが残る
 *
 * @param error - 発見時に投げられたエラー
 * @returns アクセストークンが拒否されたなら true
 */
export function isDiscoveryAuthFailure(error: unknown): boolean {
	return (
		(error instanceof OAuthEndpointError && error.status === 401) ||
		(error instanceof LlmError && error.code === "AUTH")
	);
}

/**
 * カタログを取得する
 *
 * 初回が 401 または `AUTH` で失敗した場合は、トークンを強制更新して 1 回再試行する
 * 再試行も認証エラーになった場合に限り、{@link ModelCatalogCache.invalidate} を呼び出す
 * これにより、更新の競合で最後に取得できた能力のメタデータが失われることを防ぐ
 *
 * @typeParam T - 取得結果の型
 * @param session - 強制更新つきでセッションを取得する関数
 * @param catalog - 無効化の対象となるカタログキャッシュ
 * @param run - カタログを取得する関数
 * @returns 取得結果
 */
export async function discoverOrRetryAuth<T>(
	session: (forceRefresh?: boolean) => Promise<unknown>,
	catalog: ModelCatalogCache,
	run: () => Promise<T>,
): Promise<T> {
	try {
		return await run();
	} catch (error: unknown) {
		if (isMissingOrInvalidCredential(error) || !isDiscoveryAuthFailure(error)) {
			throw error;
		}
		try {
			await session(true);
			return await run();
		} catch (retryError: unknown) {
			if (
				!isMissingOrInvalidCredential(retryError) &&
				isDiscoveryAuthFailure(retryError)
			) {
				catalog.invalidate();
			}
			throw retryError;
		}
	}
}

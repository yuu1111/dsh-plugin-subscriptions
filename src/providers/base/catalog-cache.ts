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
 */
export class ModelCatalogCache {
	private entry: CatalogSnapshot | undefined;
	private inflight: Promise<DiscoveredModel[]> | undefined;
	private seeded: Promise<void> | undefined;
	private seedDisabled = false;
	private generation = 0;

	constructor(
		private readonly persistence: CatalogPersistence,
		private readonly onChanged: () => void,
	) {}

	private cached(): readonly DiscoveredModel[] | undefined {
		if (
			this.entry === undefined ||
			Date.now() - this.entry.at >= DISCOVERY_TTL_MS
		) {
			return undefined;
		}
		return this.entry.models;
	}

	lastKnown(): readonly DiscoveredModel[] | undefined {
		return this.entry?.models;
	}

	private ensureSeeded(): Promise<void> {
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
				void this.persistence.save(snapshot).catch(() => undefined);
				if (changed) {
					this.onChanged();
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
		preferCached: boolean,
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
		void this.persistence.clear().catch(() => undefined);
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

/**
 * プールメンバーのクォータを追跡する
 *
 * プロバイダーの使用量エンドポイントから使用量を定期的に取得し、
 * 設定画面でも使う正規化済みの `ProviderUsage` のウィンドウをスケジューリング用のスコアに換算する
 *
 * スコアはリセット時刻にクォータをちょうど使い切るために必要な消費率である
 * 1 ミリ秒あたりに消費すべきウィンドウ全体に対する割合（`remaining / timeUntilReset`）で表す
 * サブスクリプションのクォータは繰り越せないため、リセットが近く残量の多いウィンドウを優先して消費する
 * したがって `quota_aware` 戦略は、消費の緊急度が最も高いメンバーを優先し、長期的には
 * 各ウィンドウでリセットと同時に残量がゼロになるように振り分ける
 */

import { OAuthEndpointError } from "../../core/oauth-error.js";
import type { ProviderId } from "../../core/provider-id.js";
import type { ProviderUsage, UsageWindow } from "../../core/usage-types.js";
import { windowApplies } from "../../core/window-match.js";
import { isMissingOrInvalidCredential } from "../base/catalog-cache.js";
import type { ConcretePoolMember } from "./family.js";

/**
 * 上限に近いメンバーは、この使用率を下回るメンバーを試した後にのみ試行する
 */
export const QUOTA_FULL_PERCENT = 95;

/**
 * サブスクリプションのクォータを使い切ったウィンドウには振り分けない
 * ただし、Codex が購入済みクレジットの残高を報告していれば振り分けられる
 *
 * 残高が不明かゼロなら使わない
 */
export const QUOTA_EXHAUSTED_PERCENT = 100;

/**
 * バックグラウンドで更新を始めるまで、使用量スナップショットを有効とみなす期間
 */
export const USAGE_TTL_MS = 5 * 60_000;

/** プロバイダーが `resetsAt` を示さない場合に仮定するウィンドウの長さ */
const FALLBACK_HORIZON_MS: Record<UsageWindow["kind"], number> = {
	session: 5 * 60 * 60_000,
	weekly: 7 * 24 * 60 * 60_000,
	other: 30 * 24 * 60 * 60_000,
};

/**
 * メンバー 1 件のクォータを、スケジューリング用に表した情報
 */
export interface MemberQuota {
	available: boolean;
	exhausted?: true;

	creditFunded?: true;
	urgency: number;
	fetchedAt: number;
}

/**
 * 取得に成功したスナップショット
 *
 * `ttlMs`（または項目固有の `cooldownMs`）が経過するまでキャッシュする
 */
interface SnapshotEntry {
	snapshot: ProviderUsage;
	fetchedAt?: number;
	error?: undefined;
	at: number;
	cooldownMs?: undefined;
}

/**
 * 取得失敗のキャッシュ
 *
 * 成功時に使う {@link SnapshotEntry} に対応するネガティブキャッシュ
 * これがなければ、失敗した Promise の結果が `entries` に残らず、エンドポイントから 429 が返るかタイムアウトするたびに、
 * 次の `quotaFor` / `snapshotFor` 呼び出しで再試行することになる
 * ウィンドウ内でのアクセスのたびに次のアクセス許可時刻を繰り下げるエンドポイントでは、
 * 再試行の繰り返しが一時的な不調で済まず、アクセスできない状態が続く
 *
 * 直近の取得成功結果があれば、`lastSnapshot` に引き継ぐ
 *
 * これにより、失敗前に実測値を使っていた
 * メンバーや表示では、クールダウン中も古い値を使い続けられる
 * データなし・緊急度ゼロの状態には切り替わらない
 */
interface FailureEntry {
	snapshot?: undefined;
	error: unknown;
	at: number;
	cooldownMs: number;
	lastSnapshot?: ProviderUsage;
	lastSnapshotAt?: number;
}

type CacheEntry = SnapshotEntry | FailureEntry;

/**
 * アカウント単位の使用量スナップショット
 *
 * 同時の取得は 1 回にまとめ、
 * 更新中は期限切れのスナップショットを返す
 *
 * 使用量エンドポイントのないプロバイダー（copilot）は
 * 取得関数がなく、緊急度は常にゼロとなるため、測定されたすべてのメンバーより後に並ぶ
 * 取得関数はプロバイダーとアカウントの組み合わせごとに必要になった時点で解決する
 * 起動後に追加されたアカウントも、初めてスコアを求めたときに追跡対象となる
 */
export class PoolUsageTracker {
	private readonly entries = new Map<string, CacheEntry>();
	private readonly inflight = new Map<string, Promise<ProviderUsage>>();

	constructor(
		private readonly fetcherFor: (
			provider: ProviderId,
			account: string,
		) => (() => Promise<ProviderUsage>) | undefined,
		private readonly ttlMs = USAGE_TTL_MS,
	) {}

	async quotaFor(
		member: ConcretePoolMember,
		normalized = false,
	): Promise<MemberQuota> {
		const key = `${member.provider}/${member.account}`;
		const fetcher = this.fetcherFor(member.provider, member.account);
		if (fetcher === undefined) {
			return { available: true, urgency: 0, fetchedAt: 0 };
		}
		const entry = this.entries.get(key);
		if (entry !== undefined) {
			const cached = this.cachedQuota(member, entry, key, fetcher, normalized);
			if (cached !== undefined) {
				return cached;
			}
		}
		try {
			const snapshot = await this.refresh(key, fetcher);
			return this.score(member, { snapshot, at: Date.now() }, normalized);
		} catch (error: unknown) {
			return this.failedQuota(
				member,
				error,
				entry?.snapshot ?? entry?.lastSnapshot,
			);
		}
	}

	private cachedQuota(
		member: ConcretePoolMember,
		entry: CacheEntry,
		key: string,
		fetcher: () => Promise<ProviderUsage>,
		normalized: boolean,
	): MemberQuota | undefined {
		const fresh = Date.now() - entry.at < (entry.cooldownMs ?? this.ttlMs);
		if (entry.snapshot === undefined) {
			return fresh
				? this.failedQuota(member, entry.error, entry.lastSnapshot)
				: undefined;
		}
		const quota = this.score(member, entry, normalized);
		if (fresh) {
			return quota;
		}
		if (
			!quota.exhausted &&
			!quota.creditFunded &&
			entry.at !== Number.NEGATIVE_INFINITY
		) {
			void this.refresh(key, fetcher).catch(() => undefined);
			return quota;
		}
		return undefined;
	}

	private failedQuota(
		member: ConcretePoolMember,
		error: unknown,
		snapshot?: ProviderUsage,
	): MemberQuota {
		const degraded = degradedQuota(error);
		const previous =
			snapshot === undefined
				? undefined
				: this.score(member, { snapshot, at: 0 });
		if (previous?.exhausted) {
			return { ...degraded, available: false, exhausted: true };
		}
		if (previous?.creditFunded) {
			return { ...degraded, available: false, urgency: 0, creditFunded: true };
		}
		return degraded;
	}

	async snapshotFor(
		provider: ProviderId,
		account: string,
		force = false,
	): Promise<ProviderUsage> {
		const fetcher = this.fetcherFor(provider, account);
		if (fetcher === undefined) {
			return { supported: false };
		}
		const key = `${provider}/${account}`;
		const entry = this.entries.get(key);
		if (
			entry !== undefined &&
			Date.now() - entry.at < (entry.cooldownMs ?? this.ttlMs)
		) {
			const cooling = this.coolingSnapshot(entry, force);
			if (cooling !== undefined) {
				return cooling;
			}
		}
		try {
			return await this.refresh(key, fetcher);
		} catch (error: unknown) {
			const failed = this.entries.get(key);
			if (
				failed?.snapshot === undefined &&
				failed?.lastSnapshot !== undefined
			) {
				return failed.lastSnapshot;
			}
			throw error;
		}
	}

	private coolingSnapshot(
		entry: CacheEntry,
		force: boolean,
	): ProviderUsage | undefined {
		if (entry.snapshot !== undefined) {
			return force ? undefined : entry.snapshot;
		}
		if (entry.lastSnapshot !== undefined) {
			return entry.lastSnapshot;
		}
		throw entry.error;
	}

	async displaySnapshotFor(
		provider: ProviderId,
		account: string,
		force = false,
	): Promise<ProviderUsage> {
		const snapshot = await this.snapshotFor(provider, account, force);
		const entry = this.entries.get(`${provider}/${account}`);
		if (!entry) {
			return snapshot;
		}
		const fetchedAt =
			entry.snapshot !== undefined
				? (entry.fetchedAt ?? entry.at)
				: entry.lastSnapshotAt;
		return {
			...snapshot,
			...(fetchedAt === undefined || !Number.isFinite(fetchedAt)
				? {}
				: { fetchedAt, staleAt: fetchedAt + this.ttlMs }),
			stale:
				entry.snapshot === undefined || Date.now() - entry.at >= this.ttlMs,
			refreshFailed: entry.snapshot === undefined,
			...(entry.snapshot === undefined
				? { retryAt: entry.at + entry.cooldownMs }
				: {}),
		};
	}

	expire(provider: ProviderId, account: string): void {
		const key = `${provider}/${account}`;
		const entry = this.entries.get(key);
		if (entry?.snapshot !== undefined) {
			this.entries.set(key, { ...entry, at: Number.NEGATIVE_INFINITY });
		}
	}

	invalidate(provider: ProviderId, account?: string): void {
		if (account !== undefined) {
			this.entries.delete(`${provider}/${account}`);
			return;
		}
		for (const key of this.entries.keys()) {
			if (key.startsWith(`${provider}/`)) {
				this.entries.delete(key);
			}
		}
	}

	private refresh(
		key: string,
		fetcher: () => Promise<ProviderUsage>,
	): Promise<ProviderUsage> {
		let pending = this.inflight.get(key);
		if (pending === undefined) {
			const prior = this.entries.get(key);
			const lastSnapshot = prior?.snapshot ?? prior?.lastSnapshot;
			const lastSnapshotAt =
				prior?.snapshot !== undefined
					? (prior.fetchedAt ?? prior.at)
					: prior?.lastSnapshotAt;
			pending = fetcher()
				.then(
					(snapshot) => {
						const fetchedAt = Date.now();
						this.entries.set(key, { snapshot, at: fetchedAt, fetchedAt });
						return snapshot;
					},
					(error: unknown) => {
						if (!isMissingOrInvalidCredential(error)) {
							this.entries.set(key, {
								error,
								at: Date.now(),
								cooldownMs: cooldownFor(error, this.ttlMs),
								...(lastSnapshot === undefined ? {} : { lastSnapshot }),
								...(lastSnapshotAt === undefined ? {} : { lastSnapshotAt }),
							});
						}
						throw error;
					},
				)
				.finally(() => {
					this.inflight.delete(key);
				});
			this.inflight.set(key, pending);
		}
		return pending;
	}

	private score(
		member: ConcretePoolMember,
		entry: SnapshotEntry,
		normalized = false,
	): MemberQuota {
		const windows = (entry.snapshot.windows ?? []).filter((window) =>
			windowApplies(window, member.model, member.provider),
		);
		let available = true;
		let urgency = 0;
		for (const window of windows) {
			if (window.usedPercent >= QUOTA_FULL_PERCENT) {
				available = false;
			}
			urgency = Math.max(
				urgency,
				normalized
					? normalizedWindowUrgency(window, Date.now())
					: windowUrgency(window),
			);
		}
		const windowExhausted = windows.some(
			(window) => window.usedPercent >= QUOTA_EXHAUSTED_PERCENT,
		);
		const creditFunded =
			windowExhausted && codexCreditsFunded(entry.snapshot, member.provider);
		const exhausted = windowExhausted && !creditFunded;
		return {
			available: available && !creditFunded,
			urgency: creditFunded ? 0 : urgency,
			fetchedAt: entry.at,
			...(exhausted ? { exhausted: true as const } : {}),
			...(creditFunded ? { creditFunded: true as const } : {}),
		};
	}
}

/**
 * Codex アカウントがサブスクリプションに含まれるクォータを使い切った後も、処理を続けられるか判定する
 * 無制限フラグがあるか、残高が正の値として報告されている場合に限り継続できる
 * スナップショットがない場合、残高がゼロの場合、超過利用をブロックされている場合は継続できない
 *
 * @param snapshot - 使用量スナップショット
 * @param provider - 対象プロバイダー
 * @returns クレジットで継続利用できるなら true
 */
export function codexCreditsFunded(
	snapshot: ProviderUsage,
	provider: ProviderId,
): boolean {
	if (provider !== "codex") {
		return false;
	}
	const credits = snapshot.credits;
	if (credits === undefined || credits.overageLimitReached === true) {
		return false;
	}
	if (credits.unlimited) {
		return true;
	}
	if (credits.balance !== undefined) {
		const balance = Number(credits.balance);
		return Number.isFinite(balance) && balance > 0;
	}
	return credits.hasCredits;
}

/**
 * 取得失敗をルーティングにどう反映するかを表す
 *
 * ログアウト済みのメンバーには振り分けられない
 * それ以外の失敗（ネットワーク障害やエンドポイントのレート制限）で振り分けを止めてはならない
 * そのメンバーはスコア 0 で引き続き利用でき、選択は通常の優先順に従う
 */
function degradedQuota(error: unknown): MemberQuota {
	return isMissingOrInvalidCredential(error)
		? { available: false, urgency: 0, fetchedAt: 0 }
		: { available: true, urgency: 0, fetchedAt: 0 };
}

/**
 * 失敗をネガティブキャッシュに保持する時間
 *
 * エンドポイントの `retry-after` があればその値を、なければ既定の TTL を使う
 */
function cooldownFor(error: unknown, defaultTtlMs: number): number {
	return error instanceof OAuthEndpointError && error.retryAfterMs !== undefined
		? error.retryAfterMs
		: defaultTtlMs;
}

/**
 * クォータを考慮する戦略で使う無次元の緊急度
 *
 * 時刻情報がなければ、リセットまでの時間に応じた加点はない
 *
 * @param window - 対象の使用量窓
 * @param now - 現在のエポックミリ秒
 * @returns 無次元の緊急度
 */
export function normalizedWindowUrgency(
	window: UsageWindow,
	now: number,
): number {
	const remaining = Math.max(0, Math.min(1, 1 - window.usedPercent / 100));
	const { durationMs, resetsAt } = window;
	if (
		durationMs === undefined ||
		!Number.isFinite(durationMs) ||
		durationMs <= 0 ||
		resetsAt === undefined ||
		!Number.isFinite(resetsAt)
	) {
		return remaining;
	}
	const timeFraction = Math.min(
		1,
		Math.max(0.001, (resetsAt - now) / durationMs),
	);
	return remaining / timeFraction;
}

/** ウィンドウ 1 件の必要消費率（1 ミリ秒あたりの割合） */
function windowUrgency(window: UsageWindow, now = Date.now()): number {
	const remaining = Math.max(0, 1 - window.usedPercent / 100);
	const horizon =
		window.resetsAt !== undefined
			? Math.max(window.resetsAt - now, 1)
			: FALLBACK_HORIZON_MS[window.kind];
	return remaining / horizon;
}

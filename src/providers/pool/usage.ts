import { OAuthEndpointError } from "../../core/oauth-error.js";
import type { ProviderId } from "../../core/provider-id.js";
import type { ProviderUsage, UsageWindow } from "../../core/usage-types.js";
import { windowApplies } from "../../core/window-match.js";
import { BADGE_FORCE_MIN_INTERVAL_MS } from "../../usage/badge-refresh-policy.js";
import { isMissingOrInvalidCredential } from "../base/catalog-cache.js";
import type { ConcretePoolMember } from "./family.js";

/**
 * 上限に近いメンバーは、この使用率を下回るメンバーを試した後にのみ試行する
 */
export const QUOTA_FULL_PERCENT = 95;

/**
 * サブスクリプションのクォータを使い切ったウィンドウには振り分けない
 */
export const QUOTA_EXHAUSTED_PERCENT = 100;

/**
 * バックグラウンドで更新を始めるまで、使用量スナップショットを有効とみなす期間
 */
export const USAGE_TTL_MS = 5 * 60_000;

/**
 * プロバイダーが `resetsAt` を示さない場合に仮定するウィンドウの長さ
 */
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
	freshEvidence?: true;

	creditFunded?: true;
	urgency: number;
	fetchedAt: number;
}

/**
 * 取得に成功したスナップショット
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
 */
export class PoolUsageTracker {
	private readonly entries = new Map<string, CacheEntry>();
	private readonly inflight = new Map<string, Promise<ProviderUsage>>();
	private readonly badgeForcedAt = new Map<string, number>();
	private readonly expiredFetches = new WeakSet<Promise<ProviderUsage>>();

	constructor(
		private readonly fetcherFor: (
			provider: ProviderId,
			account: string,
		) => (() => Promise<ProviderUsage>) | undefined,
	) {}

	async quotaFor(
		member: ConcretePoolMember,
		normalized: boolean,
		minFetchedAt?: number,
	): Promise<MemberQuota> {
		const key = `${member.provider}/${member.account}`;
		const fetcher = this.fetcherFor(member.provider, member.account);
		if (fetcher === undefined) {
			return { available: true, urgency: 0, fetchedAt: 0 };
		}
		const entry = this.entries.get(key);
		if (entry !== undefined) {
			const cached = this.cachedQuota(
				member,
				entry,
				key,
				fetcher,
				normalized,
				minFetchedAt,
			);
			if (cached !== undefined) {
				return cached;
			}
		}
		try {
			const snapshot = await this.refresh(key, fetcher);
			const stored = this.entries.get(key);
			const current = stored?.snapshot === snapshot ? stored : undefined;
			const evidence =
				current !== undefined &&
				Number.isFinite(current.at) &&
				current.at >= (minFetchedAt ?? Number.NEGATIVE_INFINITY);
			return this.score(
				member,
				{ snapshot, at: current?.fetchedAt ?? Date.now() },
				normalized,
				evidence,
			);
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
		minFetchedAt?: number,
	): MemberQuota | undefined {
		const fresh = Date.now() - entry.at < (entry.cooldownMs ?? USAGE_TTL_MS);
		if (entry.snapshot === undefined) {
			return fresh
				? this.failedQuota(member, entry.error, entry.lastSnapshot)
				: undefined;
		}
		const evidence =
			fresh &&
			Number.isFinite(entry.at) &&
			entry.at >= (minFetchedAt ?? Number.NEGATIVE_INFINITY);
		const quota = this.score(member, entry, normalized, evidence);
		if (evidence) {
			return quota;
		}
		if (
			minFetchedAt === undefined &&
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

	private async snapshotFor(
		provider: ProviderId,
		account: string,
		force: boolean,
		badge: boolean,
	): Promise<ProviderUsage> {
		const fetcher = this.fetcherFor(provider, account);
		if (fetcher === undefined) {
			return { supported: false };
		}
		const key = `${provider}/${account}`;
		const entry = this.entries.get(key);
		const now = Date.now();
		const lastForcedAt = this.badgeForcedAt.get(key);
		const bypass =
			force &&
			(!badge ||
				lastForcedAt === undefined ||
				now - lastForcedAt >= BADGE_FORCE_MIN_INTERVAL_MS);
		if (
			entry !== undefined &&
			Date.now() - entry.at < (entry.cooldownMs ?? USAGE_TTL_MS)
		) {
			const cooling = this.coolingSnapshot(entry, bypass);
			if (cooling !== undefined) {
				return cooling;
			}
		}
		try {
			if (badge && bypass && !this.inflight.has(key)) {
				this.badgeForcedAt.set(key, now);
			}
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
		force: boolean,
		badge = false,
	): Promise<ProviderUsage> {
		const snapshot = await this.snapshotFor(provider, account, force, badge);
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
				: { fetchedAt, staleAt: fetchedAt + USAGE_TTL_MS }),
			stale:
				entry.snapshot === undefined || Date.now() - entry.at >= USAGE_TTL_MS,
			refreshFailed: entry.snapshot === undefined,
			...(entry.snapshot === undefined
				? { retryAt: entry.at + entry.cooldownMs }
				: {}),
		};
	}

	expire(provider: ProviderId, account: string): void {
		const key = `${provider}/${account}`;
		const pending = this.inflight.get(key);
		if (pending !== undefined) {
			this.expiredFetches.add(pending);
		}
		const entry = this.entries.get(key);
		if (entry?.snapshot !== undefined) {
			this.entries.set(key, { ...entry, at: Number.NEGATIVE_INFINITY });
		}
	}

	invalidate(provider: ProviderId, account: string): void {
		const key = `${provider}/${account}`;
		this.entries.delete(key);
		this.badgeForcedAt.delete(key);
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
						const expired =
							pending !== undefined && this.expiredFetches.has(pending);
						this.entries.set(key, {
							snapshot,
							at: expired ? Number.NEGATIVE_INFINITY : fetchedAt,
							fetchedAt,
						});
						return snapshot;
					},
					(error: unknown) => {
						if (!isMissingOrInvalidCredential(error)) {
							this.entries.set(key, {
								error,
								at: Date.now(),
								cooldownMs: cooldownFor(error),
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
		fresh = false,
	): MemberQuota {
		const windows = entry.snapshot.supported
			? (entry.snapshot.windows ?? []).filter(
					(window) =>
						Number.isFinite(window.usedPercent) &&
						windowApplies(window, member.model, member.provider),
				)
			: [];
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
			...(fresh && windows.length > 0 ? { freshEvidence: true as const } : {}),
			...(exhausted ? { exhausted: true as const } : {}),
			...(creditFunded ? { creditFunded: true as const } : {}),
		};
	}
}

/**
 * Codex アカウントがサブスクリプションに含まれるクォータを使い切った後も、処理を続けられるか判定する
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
 */
function degradedQuota(error: unknown): MemberQuota {
	return isMissingOrInvalidCredential(error)
		? { available: false, urgency: 0, fetchedAt: 0 }
		: { available: true, urgency: 0, fetchedAt: 0 };
}

/**
 * 失敗をネガティブキャッシュに保持する時間
 */
function cooldownFor(error: unknown): number {
	return error instanceof OAuthEndpointError && error.retryAfterMs !== undefined
		? error.retryAfterMs
		: USAGE_TTL_MS;
}

/**
 * クォータを考慮する戦略で使う無次元の緊急度
 *
 * @param window - 対象の使用量窓
 * @param now - 現在のエポックミリ秒
 * @returns 無次元の緊急度
 */
function normalizedWindowUrgency(window: UsageWindow, now: number): number {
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

/**
 * ウィンドウ 1 件の必要消費率（1 ミリ秒あたりの割合）
 */
function windowUrgency(window: UsageWindow, now = Date.now()): number {
	const remaining = Math.max(0, 1 - window.usedPercent / 100);
	const horizon =
		window.resetsAt !== undefined
			? Math.max(window.resetsAt - now, 1)
			: FALLBACK_HORIZON_MS[window.kind];
	return remaining / horizon;
}

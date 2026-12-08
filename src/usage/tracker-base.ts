import { errorMessage } from "../core/http.js";
import type { TrackedProvider } from "./constants.js";
import { isTrackedProvider } from "./window-classify.js";
import type {
	AccountState,
	WindowTrackerOptions,
	WindowUsageEntry,
} from "./window-types.js";

/**
 * キー部品の連結に使う区切り文字
 *
 * プロバイダーID・アカウントキー・種別・スコープのどれにも含まれない文字を使う
 */
export const KEY_SEPARATOR = "\u0000";

/**
 * ウィンドウ追跡の状態と基礎操作を持つ基底クラス
 */
export abstract class TrackerBase {
	protected now = Number.NEGATIVE_INFINITY;
	protected readonly accounts = new Map<string, AccountState>();
	protected readonly entryById = new Map<string, WindowUsageEntry>();
	protected readonly clearedAt: Partial<Record<TrackedProvider, number>>;
	protected readonly trackingStartedAt: number;
	protected readonly options: WindowTrackerOptions;

	// Callbacks raised during an operation, run once it has finished. Running
	// them mid-transition would let a throwing or re-entrant callback leave a
	// series closed with no successor.
	protected readonly notifications: (() => void)[] = [];
	protected depth = 0;

	constructor(options: WindowTrackerOptions) {
		this.options = options;
		this.trackingStartedAt = options.trackingStartedAt;
		this.clearedAt = { ...options.clearedAt };
		if (options.state !== undefined) {
			const state = structuredClone(options.state);
			if (state.now !== undefined) {
				this.now = state.now;
			}
			for (const entry of state.entries) {
				this.entryById.set(entry.id, entry);
			}
			for (const account of state.accounts) {
				this.accounts.set(
					accountKey(account.provider, account.account),
					account,
				);
			}
		}
	}

	// Run one public operation; queued callbacks run after the outermost one finishes.
	protected operation<T>(work: () => T): T {
		this.depth++;
		try {
			return work();
		} finally {
			this.depth--;
			if (this.depth === 0) {
				for (
					let next = this.notifications.shift();
					next !== undefined;
					next = this.notifications.shift()
				) {
					try {
						next();
					} catch (error) {
						this.warn(`usage window callback failed: ${errorMessage(error)}`);
					}
				}
			}
		}
	}

	protected warn(message: string): void {
		this.options.onWarn?.(message);
	}

	// Tracked provider, finite instant, and not before tracking start or the provider's clear.
	protected admits(provider: string, at: number): provider is TrackedProvider {
		return (
			isTrackedProvider(provider) &&
			Number.isFinite(at) &&
			at >= this.cutoff(provider)
		);
	}

	protected accountState(
		provider: TrackedProvider,
		account: string,
	): AccountState {
		const key = accountKey(provider, account);
		let state = this.accounts.get(key);
		if (state === undefined) {
			state = { provider, account, snapshotSeen: false, series: [] };
			this.accounts.set(key, state);
		}
		return state;
	}

	protected cutoff(provider: TrackedProvider): number {
		return Math.max(
			this.trackingStartedAt,
			this.clearedAt[provider] ?? Number.NEGATIVE_INFINITY,
		);
	}
}

/**
 * プロバイダーとアカウントからアカウント状態のキーを作る
 *
 * @param provider - プロバイダーID
 * @param account - アカウントキー
 * @returns アカウント状態のキー
 */
export function accountKey(provider: string, account: string): string {
	return [provider, account].join(KEY_SEPARATOR);
}

/**
 * スコープがあるときだけ scope を持つオブジェクトを返す
 *
 * スコープなしのオブジェクトに scope キーを残さないために使う
 *
 * @param scope - 系列のスコープ
 * @returns scope を持つオブジェクト、スコープがなければ空のオブジェクト
 */
export function scopeField(scope: string | undefined): { scope?: string } {
	return scope === undefined ? {} : { scope };
}

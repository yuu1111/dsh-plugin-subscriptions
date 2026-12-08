import { sleep } from "./usage-files.js";
import type { AccountState, WindowUsageEntry } from "./window-types.js";

/**
 * an entry this process stops following at `at`; a Window 0 closes, a real entry ends early as detected.
 *
 * @param entry - 閉じるエントリ
 * @param at - 閉じる時刻
 * @returns 閉じた形のエントリ
 */
export function closeAtDiscovery(
	entry: WindowUsageEntry,
	at: number,
): WindowUsageEntry {
	return entry.window0 === undefined
		? { ...entry, status: "ended-early", endedAt: at, endReason: "detected" }
		: { ...entry, status: "closed", endedAt: at };
}

/**
 * マップから値を取り出し、無ければ作って入れる
 *
 * @typeParam K - 鍵の型
 * @typeParam V - 値の型
 * @param map - 対象のマップ
 * @param key - 鍵
 * @param create - 値の生成関数
 * @returns マップにある値、または作った値
 */
export function getOrCreate<K, V>(map: Map<K, V>, key: K, create: () => V): V {
	let value = map.get(key);
	if (value === undefined) {
		value = create();
		map.set(key, value);
	}
	return value;
}

/**
 * エントリが undefined でないことを判定する型ガード
 *
 * @param entry - 判定するエントリ
 * @returns エントリなら true
 */
export function isEntry(
	entry: WindowUsageEntry | undefined,
): entry is WindowUsageEntry {
	return entry !== undefined;
}

/**
 * アカウントの状態が undefined でないことを判定する型ガード
 *
 * @param account - 判定するアカウントの状態
 * @returns アカウントの状態なら true
 */
export function isAccount(
	account: AccountState | undefined,
): account is AccountState {
	return account !== undefined;
}

/**
 * Whether `work` settles within `ms`; the bound's timer is cleared as soon as it does.
 *
 * @param work - 待つ処理
 * @param ms - 待つ上限のミリ秒
 * @returns 時間内に終われば true
 */
export async function finishesWithin(
	work: Promise<unknown>,
	ms: number,
): Promise<boolean> {
	const bound = sleep(ms);
	try {
		return await Promise.race([
			work.then(
				() => true,
				() => true,
			),
			bound.then(() => false),
		]);
	} finally {
		bound.cancel();
	}
}

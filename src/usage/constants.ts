import { PROVIDER_IDS, type ProviderId } from "../core/provider-id.js";
import type { UsageWindow } from "../core/usage-types.js";

/**
 * 使用量を集計するサブスクリプション経路
 *
 * Copilot 以外の全プロバイダーが対象
 */
export type TrackedProvider = Exclude<ProviderId, "copilot">;

/**
 * 使用量を追跡するプロバイダーの一覧
 *
 * 追跡対象かどうかの判定にはすべてこの一覧を使う
 */
export const USAGE_TRACKED_PROVIDERS: readonly TrackedProvider[] =
	PROVIDER_IDS.filter(
		(provider): provider is TrackedProvider => provider !== "copilot",
	);

/**
 * 表示できるウィンドウ種別
 *
 * `unclassified` は観測した期間の長さで分類できるまで表示しない
 */
export type WindowKind = "5h" | "weekly" | "monthly" | "unclassified";

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

/**
 * 分類と公称の開始時刻を求める規則に使うウィンドウ長（ミリ秒）
 */
export const WINDOW_LENGTH_MS = {
	fiveHour: 5 * HOUR_MS,
	weekly: 7 * DAY_MS,
	monthlyMin: 28 * DAY_MS,
	monthlyMax: 31 * DAY_MS,
} as const;

/**
 * 開始時刻の規則 3
 *
 * 公称のウィンドウ長が定まっている種別ごとに、その長さを定義する
 *
 * 月次には公称値がない
 */
export const NOMINAL_LENGTH_MS: Readonly<Partial<Record<WindowKind, number>>> =
	{
		"5h": WINDOW_LENGTH_MS.fiveHour,
		weekly: WINDOW_LENGTH_MS.weekly,
	};

/**
 * プロバイダーが報告するウィンドウ種別と、追跡に使う種別の対応
 *
 * `other` は期間の長さで分類する
 */
export const REPORTED_KIND: Readonly<
	Record<Exclude<UsageWindow["kind"], "other">, WindowKind>
> = {
	session: "5h",
	weekly: "weekly",
};

/**
 * プロバイダーが `UsageWindow.durationMs` でウィンドウ長を開示する場合に、
 * そのプロバイダーと開始時刻の規則を対応付ける
 *
 * Grok の `durationMs` は
 * `currentPeriod.start` をもとに算出されるため、`resetsAt − durationMs` が
 * 開示された開始時刻になる（規則 1）
 *
 * Codex は `limit_window_seconds` を報告する（規則 2）
 * Claude の `durationMs` は固定値を使った公称値（規則 3）なので、
 * 値を設定しない Antigravity と同じく、この対応表には含めない
 */
export const DISCLOSED_START_SOURCE: Readonly<
	Partial<Record<TrackedProvider, "disclosed" | "length">>
> = {
	grok: "disclosed",
	codex: "length",
};

/**
 * プラグイン経由で Codex クレジットを引き換えた時点でリセットされるウィンドウ種別
 */
export const REDEMPTION_RESET_KINDS: readonly WindowKind[] = ["5h", "weekly"];

/**
 * リセット時刻を同一とみなすための厳格な許容差
 *
 * 観測したリセット時刻と
 * 開いているエントリのリセット時刻との差がこの範囲内なら、同じウィンドウに
 * おける時刻の揺れとみなす
 *
 * 差がこれより大きければ早期リセットとみなす
 *
 * 選定根拠（オフライン
 *
 * プロバイダーへのリクエストは送っていない）：
 * 取得のたびに計算上変動しうるのは Codex が `reset_after_seconds` にフォールバックする
 * 場合だけで、`resetsAt = response time + seconds` になる
 *
 * ずれは応答遅延
 * （プールの使用量取得は 10 秒、引き換え時の取得は 20 秒が上限
 *
 * 設定画面の RPC に
 * 上限はない）に、秒単位の丸めによる最大 1 秒を加えたもの
 *
 * 絶対時刻
 * （`reset_at`、Claude と Grok の RFC 3339 形式の時刻）は取得のたびに変わらない
 * 60 秒は上限のある応答遅延のうち最長のものの 3 倍で、リセット時刻が数分から数日ずれる
 * 実際の早期リセットより十分短い
 *
 * 意図的に許容差を小さくしている
 *
 * 1 つのウィンドウを
 * 分けても読み込み時に統合できるが、別々のウィンドウを統合すると元に戻せない
 * 実環境で時刻の揺れを測定したら見直す
 */
export const RESET_MATCH_TOLERANCE_MS = 60_000;

/**
 * キャッシュ書き込みの内訳を保持期間別に保存する唯一のプロバイダー
 *
 * 他のプロバイダーでは内訳を保存しない
 */
export const CACHE_WRITE_SPLIT_PROVIDER: TrackedProvider = "claude";

/**
 * C5 の保存待ち時間
 *
 * 最初の未保存の変更から計り、異常終了時に失われるのは
 * 最大でこの時間分の集計となる
 *
 * オフラインで、3 アカウントに開いているエントリが
 * あるプロバイダーを 200 回保存したところ、1 回の保存（ロック取得、読み込み、統合、
 * アトミックなリネーム、ロック解除）は中央値 1.1 ミリ秒、p95 で 1.8 ミリ秒だった
 * この待ち時間は書き込みの所要時間ではなく、プロセス間のロック競合の頻度を抑える
 * ために設ける
 *
 * 5 秒にすると、数秒おきにリクエストを送るエージェントでも保存は
 * 待ち時間につき最大 1 回で、異常終了しても失われるのは末尾の数秒分に限られる
 */
export const USAGE_SAVE_DELAY_MS = 5_000;

/**
 * 使用量のロックが取得されてからこの時間を超えたら、保存中にプロセスが異常終了したと
 * みなしてロックを引き継ぐ（SAVE-LOCK）
 *
 * ロックを保持するのは通常ミリ秒単位なので、
 * 10 秒なら遅いディスクでも 3 桁分の余裕があり、終了時に別プロセスのロックを
 * 待つ時間も制限できる
 *
 * 実行中のプロセスのロックを引き継ぐのはこの時間を
 * 超えたときだけ
 *
 * その場合も両方の保存処理がファイル全体をアトミックに置き換えるため、
 * 最悪でも片方の増分を失うだけで、ファイルは破損しない
 */
export const USAGE_LOCK_STALE_MS = 10_000;

/**
 * 終了時とクリア時に、ロックを取得できるまで再試行する間隔
 */
export const USAGE_LOCK_POLL_MS = 100;

/**
 * 終了時の保存にかける時間の上限
 *
 * 取得済みのロックを引き継げるようになるまでの
 * 待ち時間に、保存処理そのもののために同じ長さを加える
 *
 * ディスクが応答せず
 * 保存が止まっても、終了処理がいつまでも待ち続けることはない
 */
export const USAGE_SHUTDOWN_LOCK_WAITS = 2;

/**
 * リクエストがないときにストアがトラッカーの時刻を進める間隔
 *
 * トラッカーは遷移を
 * 本来の時刻で適用するため、ウィンドウはリセット時刻ちょうどに閉じる
 * この間隔が制限するのは、終了が保存されるまでの遅れだけ
 */
export const USAGE_ADVANCE_INTERVAL_MS = 60_000;

/**
 * 使用量ディレクトリ内のファイル名
 */
export const USAGE_FILES = {
	meta: "meta.json",
	open: "open.json",
	preTracking: "pre-tracking.json",
	closedPrefix: "closed-",
	closedSuffix: ".jsonl",
	lockSuffix: ".lock",
	metaLock: "meta",
	tempMark: ".tmp-",
	corruptMark: ".corrupt-",
} as const;

/**
 * DSH ホーム配下の使用量ディレクトリ：`plugins/subscriptions/usage`
 */
export const USAGE_DIR_SEGMENTS = [
	"plugins",
	"subscriptions",
	"usage",
] as const;

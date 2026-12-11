// Per-model default reasoning effort overrides — the durable half of the
// Settings page's per-model "default effort" pickers.
//
// The file lives at `~/.dsh/plugins/subscriptions/model-defaults.json`
// (mode 0600, atomic replace). Shape: `{ "<provider>": { "<model id>": "<effort>" } }`.
// An absent entry means "follow the provider's own default": the `Default`
// chip the model picker shows when the discovered catalog advertises no
// default at all.
//
// Writes are single-process and atomic, but *not* as serialised as the rest
// of the page: the Settings page disables only the row being saved, so two
// rows saved back to back can overlap. The write chain below serialises them,
// so no update is lost to a read-modify-write race. Every read comes from the
// in-memory snapshot, so the on-disk file only needs to survive a restart: a
// malformed file reads as empty and is rewritten on the next save, never
// taking the plugin down with it.
import {
	chmod,
	mkdir,
	readFile,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { dirname } from "node:path";
import { dshHomePath } from "@deepseek-ai/dsh-home-paths";
import { parseJsonText } from "../core/json-text.js";
import { PROVIDER_IDS, type ProviderId } from "../core/provider-id.js";

/**
 * モデル ID と、そのモデルに設定した既定の推論 effort ID の対応
 */
export type ModelDefaultMap = Readonly<Record<string, string>>;

/**
 * プロバイダールートとモデルごとの既定値の対応
 */

export type ModelDefaults = Readonly<
	Partial<Record<ProviderId, ModelDefaultMap>>
>;

/**
 * 既定値ファイルの絶対パス
 *
 * @returns 既定値ファイルの絶対パス
 */
export function modelDefaultsFilePath(): string {
	return dshHomePath("plugins", "subscriptions", "model-defaults.json");
}

const EMPTY: ModelDefaults = Object.freeze({});
/** すべての利用元（アダプターと RPC）が読み取るメモリ上のスナップショット */
let current: ModelDefaults = EMPTY;
/** 必要になった時点で、プロセスごとに一度だけファイルを読み込む処理 */
let ready: Promise<void> | undefined;
/** 呼び出し元に伝える直近の読み込みエラー（既定値は空のまま） */
let loadError: unknown;

/**
 * 書き込みはすべて直列化する
 *
 * 読み込み・変更・書き込みの途中で別の保存が割り込むと、
 * 直後の保存が古い `current` を基にスナップショットを作り、最初の更新が通知なしに失われる
 * UI は保存中の行しか無効にしないため、保存が重なることはあり得る
 */
let writeChain: Promise<void> = Promise.resolve();

/**
 * 永続化されたプロバイダー 1 件分の設定を検証する
 *
 * 文字列から文字列へのマップ、または undefined を返す
 * 形式が不正な場合は、セクションごとではなく該当する *項目* だけを除外する
 *
 * たとえば手動編集で
 * 引用符が抜けた値が 1 つあっても、そのプロバイダーの全モデルの設定を通知なしに解除しない
 * 除外した項目は、設定の消失に気づけるよう、呼び出し元が通知できる形で報告する
 */
function sanitizeProvider(
	value: unknown,
	dropped: string[],
): ModelDefaultMap | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return undefined;
	}
	const entries: Record<string, string> = {};
	for (const [model, effort] of Object.entries(value)) {
		if (typeof effort !== "string" || effort.length === 0) {
			dropped.push(model);
			continue;
		}
		entries[model] = effort;
	}
	if (Object.keys(entries).length === 0) {
		return undefined;
	}
	return Object.freeze(entries);
}

/**
 * 読み込んだ設定文書を検証する
 *
 * 既知のプロバイダーだけを対象とし、形式が不正なセクションは除外する
 */
function sanitizeDefaults(value: unknown): {
	defaults: ModelDefaults;
	dropped: string[];
} {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return { defaults: EMPTY, dropped: [] };
	}
	const record = new Map(Object.entries(value));
	const result: Partial<Record<ProviderId, ModelDefaultMap>> = {};
	const dropped: string[] = [];
	for (const provider of PROVIDER_IDS) {
		const section = sanitizeProvider(record.get(provider), dropped);
		if (section !== undefined) {
			result[provider] = section;
		}
	}
	return { defaults: Object.freeze(result), dropped };
}

/**
 * ディスク上のファイルを読み込んで検証する
 *
 * ファイルがなければ空として扱う
 */
async function loadFile(path: string): Promise<ModelDefaults> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") {
			return EMPTY;
		}
		throw error;
	}
	try {
		const { defaults, dropped } = sanitizeDefaults(parseJsonText(text));
		if (dropped.length > 0) {
			loadError = new Error(
				`subscriptions model defaults: ${dropped.length} malformed entr${dropped.length === 1 ? "y" : "ies"} skipped (${dropped.join(", ")}); fix or delete the file`,
			);
		}
		return defaults;
	} catch (error) {
		throw new Error(
			`subscriptions model defaults at ${path} are not valid JSON; fix or delete the file`,
			{ cause: error },
		);
	}
}

/**
 * ディスクからモジュールの状態を 1 回だけ読み込む
 *
 * 失敗した場合は既定値を空のままにする
 */
async function ensureReady(): Promise<void> {
	ready ??= loadFile(modelDefaultsFilePath()).then(
		(loaded) => {
			current = loaded;
			// loadFile itself sets loadError for skipped entries; do not clobber it.
		},
		(error) => {
			loadError = error;
			current = EMPTY;
		},
	);
	return ready;
}

/** 所有者だけにアクセスを許可し、スナップショットをアトミックに永続化する */
async function atomicPersist(
	defaults: ModelDefaults,
	path: string,
): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
	try {
		await writeFile(tmp, JSON.stringify(defaults, null, 2), { mode: 0o600 });
		await chmod(tmp, 0o600);
		await rename(tmp, path);
	} catch (error) {
		await rm(tmp, { force: true });
		throw error;
	}
}

let persistDefaults: (defaults: ModelDefaults, path: string) => Promise<void> =
	atomicPersist;

/**
 * プロバイダー 1 件分の設定を複製する
 *
 * 設定がなければ undefined を返す
 * 複製にはプロトタイプを持たせない
 *
 * プロバイダーのカタログ由来のモデル ID をオブジェクトのキーに使い、
 * 利用元がそのキーで直接参照する（たとえば index.ts の RPC カタログ）
 *
 * プロトタイプを持たせると、
 * `toString` のような ID では、型宣言上は文字列を返すはずの参照が継承した *関数* を返してしまう
 */
function sectionOf(
	defaults: ModelDefaults,
	provider: ProviderId,
): ModelDefaultMap | undefined {
	const section = defaults[provider];
	if (section === undefined) {
		return undefined;
	}
	return Object.assign(Object.create(null) as ModelDefaultMap, section);
}

/**
 * 既定値ストアを初期化する
 *
 * @internal テスト用にエクスポートする
 *   index.ts は apply 時に呼び出すため、
 * 以降の同期読み取りでは永続化済みの状態を参照できる
 */
export async function loadModelDefaults(): Promise<void> {
	await ensureReady();
}

/**
 * 直近の読み込みエラー、または読み込み時に除外した項目についての警告
 * 利用元では診断にだけ使う
 *
 * @returns 直近のエラーまたは警告、なければ undefined
 */
export function modelDefaultsLoadError(): unknown {
	return loadError;
}

/**
 * モデル 1 件に設定された既定の effort
 *
 * 設定がなければ undefined を返し、
 * 選択画面ではプロバイダー自身の既定値に従う
 *
 * @internal アダプターの `defaultEffortOf` オプション用にエクスポートする
 * @param provider - プロバイダー ID
 * @param model - モデル ID
 * @returns 設定された既定の effort
 */
export function defaultEffortOf(
	provider: ProviderId,
	model: string,
): string | undefined {
	const section = current[provider];
	if (section === undefined) {
		return undefined;
	}
	// Own-property lookup: a model id is provider-supplied catalog data, and a
	// plain index would inherit from Object.prototype for names like
	// `toString`, handing a *function* to mergeReasoning (which then throws and
	// breaks that model's resolution).
	return Object.hasOwn(section, model) ? section[model] : undefined;
}

/**
 * RPC インターフェースでの表示と差分比較に使う、元の状態とは独立したスナップショット
 *
 * @returns 複製した既定値
 */
export function modelDefaultsSnapshot(): ModelDefaults {
	const result: Partial<Record<ProviderId, ModelDefaultMap>> = {};
	for (const provider of PROVIDER_IDS) {
		const section = sectionOf(current, provider);
		if (section !== undefined) {
			result[provider] = section;
		}
	}
	return Object.freeze(result);
}

/**
 * モデル 1 件分の既定の effort を設定または解除し、永続化する
 * アトミックな書き込みに成功してからメモリ上のスナップショットを更新するため、
 * 書き込みに失敗しても実行時の状態がファイルの内容に先行することはない
 *
 * @param provider - サブスクリプションのプロバイダールート
 * @param model - API に送るモデル ID
 * @param effort - effort ID
 *   上書き設定を解除する場合は undefined
 */
export function setDefaultEffort(
	provider: ProviderId,
	model: string,
	effort: string | undefined,
): Promise<void> {
	// Chained behind every earlier write: the snapshot `current` is read inside
	// the chain, so two overlapping saves cannot lose either update. The caller
	// receives the promise of its own write (a rejection propagates), not the
	// shared chain.
	const run = writeChain.then(async () => {
		await ensureReady();
		const section = { ...sectionOf(current, provider) };
		if (effort === undefined) {
			delete section[model];
		} else {
			section[model] = effort;
		}
		const next: Partial<Record<ProviderId, ModelDefaultMap>> = { ...current };
		if (Object.keys(section).length === 0) {
			delete next[provider];
		} else {
			next[provider] = Object.freeze(section);
		}
		const frozen = Object.freeze(next);
		await persistDefaults(frozen, modelDefaultsFilePath());
		current = frozen;
	});
	// Keep the chain alive even when one write fails, or every later save would
	// be stuck behind the rejected promise. The caller has already received the
	// rejection through `run`.
	writeChain = run.catch(() => undefined);
	return run;
}

/**
 * メモリ上の状態とキャッシュした読み込み結果を破棄する
 *
 * テスト専用
 * 次の `loadModelDefaults` の前に、テストスイートが遅延初期化されるシングルトンをリセットできる
 *
 * @internal テスト専用のエクスポートであり、プラグインの公開インターフェースには含まれない
 */
export async function resetModelDefaultsForTests(): Promise<void> {
	current = EMPTY;
	ready = undefined;
	loadError = undefined;
	writeChain = Promise.resolve();
	persistDefaults = atomicPersist;
}

/**
 * テスト専用の差し替え口
 *
 * アトミックな永続化処理を差し替え、実際の書き込み経路で失敗を起こす
 * 失敗が呼び出し元に伝わり、後続の書き込みが止まらないことを検証できる
 * （resetModelDefaultsForTests で本来の実装に戻る）
 *
 * @internal テスト専用のエクスポート
 * @param persist - 差し替える永続化関数
 */
export function overridePersistForTests(
	persist: (defaults: ModelDefaults, path: string) => Promise<void>,
): void {
	persistDefaults = persist;
}

/**
 * 検出したモデルカタログを `~/.dsh/plugins/subscriptions/models.json` に保存する、
 * 各プロバイダーの {@link ModelCatalogCache} の永続化部分
 *
 * プロバイダーごとに 1 件、
 * 最後に取得できたカタログを取得時刻とともに保存する
 *
 * これにより、再起動やネットワーク障害が
 * あっても、能力のメタデータ（推論の努力度）が残る
 *
 * 認証ストアと違ってこのファイルはキャッシュなので、欠落・破損・形式不正は通知せず、
 * ファイルがないものとして扱う
 *
 * 次にモデル検出に成功したときに書き直せるためである
 * 読み込み時は厳密に検証する
 *
 * 不正な項目を `resolveModel` 経由で返すと、ハーネスの
 * メタデータ検証が呼び出しのたびに例外を送出し、代替情報がない場合よりも状況が悪くなる
 */

import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { dshHomePath } from "@deepseek-ai/dsh-home-paths";
import { ReasoningEffortId } from "@deepseek-ai/dsh-llm";
import { renameWithRetry } from "../../core/fs-retry.js";
import { isRecord } from "../../core/is-record.js";
import { parseJsonText } from "../../core/json-text.js";
import type { ProviderId } from "../../core/provider-id.js";
import type { CatalogPersistence, CatalogSnapshot } from "./catalog-cache.js";
import type { DiscoveredModel } from "./models.js";

/**
 * カタログストアファイルの絶対パス
 *
 * @returns `dshHomePath('plugins', 'subscriptions', 'models.json')`
 */
export function modelsFilePath(): string {
	return dshHomePath("plugins", "subscriptions", "models.json");
}

/**
 * ファイル上の未検証の構造
 *
 * プロバイダーごとに既定アカウントのスナップショットを 1 件持ち、
 * それ以外のアカウントは `accounts[provider][account]` に格納する
 */
type CatalogFile = Partial<Record<ProviderId, unknown>> & {
	accounts?: unknown;
};

/**
 * ファイル内のアカウント別セクション
 *
 * 存在しないか形式が不正なら `undefined`
 */
function accountSection(
	store: CatalogFile,
	provider: ProviderId,
): Record<string, unknown> | undefined {
	const accounts = store.accounts;
	if (!isRecord(accounts)) {
		return undefined;
	}
	const section = accounts[provider];
	return isRecord(section) ? section : undefined;
}

/**
 * 永続化した推論の努力度の項目 1 件を検証する
 *
 * @param entry - 検証前の努力度の項目
 * @param seen - このモデルですでに受け入れた ID の集合
 *   検証に通ると新しい ID を追加する
 * @returns 検証済みの努力度
 *   形式が不正か ID が重複している場合は `undefined`
 */
function sanitizeEffort(
	entry: unknown,
	seen: Set<string>,
): NonNullable<DiscoveredModel["reasoning"]>["efforts"][number] | undefined {
	if (!isRecord(entry)) {
		return undefined;
	}
	const effort = entry;
	if (
		typeof effort.id !== "string" ||
		effort.id.length === 0 ||
		typeof effort.name !== "string" ||
		effort.name.length === 0 ||
		(effort.description !== undefined &&
			typeof effort.description !== "string") ||
		seen.has(effort.id)
	) {
		return undefined;
	}
	seen.add(effort.id);
	return {
		id: ReasoningEffortId(effort.id),
		name: effort.name,
		...(effort.description === undefined
			? {}
			: { description: effort.description }),
	};
}

/**
 * 永続化した推論設定 1 件を検証する
 *
 * 形式が不正なら `undefined` を返す
 */
function sanitizeReasoning(
	value: unknown,
): NonNullable<DiscoveredModel["reasoning"]> | undefined {
	if (typeof value !== "object" || value === null) {
		return undefined;
	}
	const raw = value as { efforts?: unknown; defaultEffort?: unknown };
	if (!Array.isArray(raw.efforts) || raw.efforts.length === 0) {
		return undefined;
	}
	const seen = new Set<string>();
	const efforts: NonNullable<DiscoveredModel["reasoning"]>["efforts"] = [];
	for (const entry of raw.efforts) {
		const effort = sanitizeEffort(entry, seen);
		if (effort === undefined) {
			return undefined;
		}
		efforts.push(effort);
	}
	if (
		raw.defaultEffort !== undefined &&
		(typeof raw.defaultEffort !== "string" || !seen.has(raw.defaultEffort))
	) {
		return undefined;
	}
	return {
		efforts,
		...(raw.defaultEffort === undefined
			? {}
			: { defaultEffort: ReasoningEffortId(raw.defaultEffort as string) }),
	};
}

/**
 * 省略可能なフィールドが未設定か、検証条件を満たすかを判定する
 *
 * @param value - 検証前のフィールド値
 * @param check - 値が設定されている場合に妥当性を判定する関数
 * @returns フィールドが未設定か、値が有効なら `true`
 */
function absentOr(value: unknown, check: (value: unknown) => boolean): boolean {
	return value === undefined || check(value);
}

/** 値が正の整数かどうかを判定する */
function isPositiveInteger(value: unknown): boolean {
	return typeof value === "number" && Number.isInteger(value) && value > 0;
}

/** 値が正の安全な整数かどうかを判定する */
function isPositiveSafeInteger(value: unknown): boolean {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/**
 * モデルを識別するフィールドと数値フィールドの形式を検証する
 *
 * @param raw - 永続化した検証前のモデル
 * @returns 設定済みのすべてのフィールドが所定の型と範囲を満たしていれば `true`
 */
function hasValidScalars(raw: Record<string, unknown>): boolean {
	return (
		typeof raw.id === "string" &&
		raw.id.length > 0 &&
		typeof raw.name === "string" &&
		raw.name.length > 0 &&
		absentOr(raw.description, (v) => typeof v === "string") &&
		absentOr(raw.contextWindow, isPositiveInteger) &&
		absentOr(raw.maxContextWindow, isPositiveSafeInteger) &&
		absentOr(
			raw.contextWindowOptions,
			(v) => Array.isArray(v) && v.length > 0 && v.every(isPositiveSafeInteger),
		) &&
		absentOr(raw.maxOutputTokens, isPositiveSafeInteger) &&
		absentOr(raw.priority, (v) => typeof v === "number" && Number.isFinite(v))
	);
}

/**
 * モデルの列挙値に相当するフィールドとフラグの形式を検証する
 *
 * @param raw - 永続化した検証前のモデル
 * @returns 設定済みのすべてのフィールドが許可された値なら `true`
 */
function hasValidFlags(raw: Record<string, unknown>): boolean {
	return (
		absentOr(raw.thinkingType, (v) => v === "enabled" || v === "adaptive") &&
		absentOr(raw.fastTier, (v) => typeof v === "boolean") &&
		absentOr(
			raw.copilotWire,
			(v) => v === "chat-completions" || v === "responses",
		) &&
		absentOr(raw.copilotResponses, (v) => typeof v === "boolean") &&
		absentOr(
			raw.inputModalities,
			(v) =>
				Array.isArray(v) &&
				v.length > 0 &&
				v.every((modality) => modality === "text" || modality === "image"),
		)
	);
}

/**
 * 永続化した Antigravity のプロファイル 1 件を検証する
 *
 * @param profile - 検証前のプロファイル
 * @returns 検証済みのプロファイル
 *   形式が不正なら `undefined`
 */
function sanitizeAntigravity(
	profile: unknown,
): DiscoveredModel["antigravity"] | undefined {
	if (!isRecord(profile)) {
		return undefined;
	}
	if (
		typeof profile.visible !== "boolean" ||
		(profile.thinkingLevel !== undefined &&
			(typeof profile.thinkingLevel !== "string" ||
				!["LOW", "MEDIUM", "HIGH"].includes(profile.thinkingLevel))) ||
		(profile.thinkingBudget !== undefined &&
			(typeof profile.thinkingBudget !== "number" ||
				!Number.isSafeInteger(profile.thinkingBudget) ||
				profile.thinkingBudget < -1))
	) {
		return undefined;
	}
	return {
		visible: profile.visible,
		...(profile.thinkingLevel === undefined
			? {}
			: {
					thinkingLevel: profile.thinkingLevel as "LOW" | "MEDIUM" | "HIGH",
				}),
		...(profile.thinkingBudget === undefined
			? {}
			: { thinkingBudget: profile.thinkingBudget as number }),
	};
}

/**
 * 値があればキーを 1 つ持つオブジェクト、なければ空のオブジェクトを作る
 *
 * @typeParam K - キー名
 * @typeParam V - 値の型
 * @param key - 設定するプロパティ
 * @param value - 設定する値
 *   プロパティを省く場合は `undefined`
 * @returns 結果のオブジェクトにスプレッドできるオブジェクト
 */
function present<K extends string, V>(
	key: K,
	value: V | undefined,
): { [P in K]?: V } {
	return value === undefined ? {} : ({ [key]: value } as { [P in K]?: V });
}

/**
 * 永続化したモデル 1 件を検証する
 *
 * 形式が不正なら `undefined` を返す
 */
function sanitizeModel(value: unknown): DiscoveredModel | undefined {
	if (!isRecord(value)) {
		return undefined;
	}
	const raw = value;
	if (!hasValidScalars(raw) || !hasValidFlags(raw)) {
		return undefined;
	}
	const reasoning =
		raw.reasoning === undefined ? undefined : sanitizeReasoning(raw.reasoning);
	if (raw.reasoning !== undefined && reasoning === undefined) {
		return undefined;
	}
	const antigravity =
		raw.antigravity === undefined
			? undefined
			: sanitizeAntigravity(raw.antigravity);
	if (raw.antigravity !== undefined && antigravity === undefined) {
		return undefined;
	}
	const contextWindowOptions = raw.contextWindowOptions as number[] | undefined;
	const inputModalities = raw.inputModalities as
		| ("text" | "image")[]
		| undefined;
	return {
		id: raw.id as string,
		name: raw.name as string,
		...present("description", raw.description as string | undefined),
		...present("contextWindow", raw.contextWindow as number | undefined),
		...present("maxContextWindow", raw.maxContextWindow as number | undefined),
		...present(
			"contextWindowOptions",
			contextWindowOptions && [...contextWindowOptions],
		),
		...present("maxOutputTokens", raw.maxOutputTokens as number | undefined),
		...present("priority", raw.priority as number | undefined),
		...present("reasoning", reasoning),
		...present(
			"thinkingType",
			raw.thinkingType as "enabled" | "adaptive" | undefined,
		),
		...present("antigravity", antigravity),
		...present("fastTier", raw.fastTier as boolean | undefined),
		...present(
			"copilotWire",
			raw.copilotWire as "chat-completions" | "responses" | undefined,
		),
		...present("copilotResponses", raw.copilotResponses as boolean | undefined),
		...present("inputModalities", inputModalities && [...inputModalities]),
	};
}

/**
 * 永続化したスナップショット 1 件を厳密に検証する
 *
 * 不正なフィールドが 1 つでもあれば、
 * 修復せずにスナップショット全体を破棄する
 *
 * 次にモデル検出に成功したときに項目を書き直せるためである
 *
 * @param value - ファイル内のプロバイダー別の検証前の項目
 * @returns 検証済みのスナップショット
 *   利用できない場合は `undefined`
 */
export function sanitizeSnapshot(value: unknown): CatalogSnapshot | undefined {
	if (typeof value !== "object" || value === null) {
		return undefined;
	}
	const raw = value as { at?: unknown; models?: unknown };
	if (typeof raw.at !== "number" || !Number.isFinite(raw.at)) {
		return undefined;
	}
	if (!Array.isArray(raw.models) || raw.models.length === 0) {
		return undefined;
	}
	const seen = new Set<string>();
	const models: DiscoveredModel[] = [];
	for (const entry of raw.models) {
		const model = sanitizeModel(entry);
		if (model === undefined || seen.has(model.id)) {
			return undefined;
		}
		seen.add(model.id);
		models.push(model);
	}
	return { at: raw.at, models };
}

/**
 * ファイル全体を読む
 *
 * ファイルが存在しないか解析できない場合は、空のキャッシュとして扱う
 */
async function readCatalogFile(path: string): Promise<CatalogFile> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch {
		return {};
	}
	try {
		// Tolerate a leading BOM, or a hand-edited cache would silently read as
		// empty and the model dropdown would fall back to the static list.
		const parsed: unknown = parseJsonText(text);
		if (
			typeof parsed !== "object" ||
			parsed === null ||
			Array.isArray(parsed)
		) {
			return {};
		}
		return parsed as CatalogFile;
	} catch {
		return {};
	}
}

// Windows refuses to replace a file another handle holds open without
// `FILE_SHARE_DELETE` (an indexer, antivirus scan, or a second dsh profile
// reading the cache), surfacing as a transient `EPERM`/`EBUSY`/`EACCES` on
// `rename` (issue #129). Retry briefly before giving the write up.
/** 一時ファイルをリネームして、ファイル全体をアトミックに保存する */
async function writeCatalogFile(
	store: CatalogFile,
	path: string,
): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
	try {
		await writeFile(tmp, JSON.stringify(store, null, 2));
		await renameWithRetry(tmp, path);
	} catch (error) {
		await rm(tmp, { force: true });
		throw error;
	}
}

/** 複数アカウントで同時にモデルを検出しても他のアカウントの結果を消さないよう、スナップショットの更新を直列化する */
const catalogWrites = new Map<string, Promise<void>>();

function updateCatalogFile(
	path: string,
	update: (store: CatalogFile) => boolean,
): Promise<void> {
	const pending = (catalogWrites.get(path) ?? Promise.resolve())
		.catch(() => undefined)
		.then(async () => {
			const store = await readCatalogFile(path);
			if (update(store)) {
				await writeCatalogFile(store, path);
			}
		});
	catalogWrites.set(path, pending);
	void pending
		.finally(() => {
			if (catalogWrites.get(path) === pending) {
				catalogWrites.delete(path);
			}
		})
		.catch(() => undefined);
	return pending;
}

/**
 * 共有の `models.json` ファイルを使い、1 プロバイダーのカタログキャッシュを永続化する
 * スナップショットの変更は、プロバイダーやアカウントをまたいで直列化する
 *
 * @param provider - ファイル内の項目のキーとなるプロバイダールート
 * @param path - ストアファイルのパス
 *   既定値は {@link modelsFilePath}
 * @returns {@link ModelCatalogCache} の永続化フック
 */
export function catalogStore(
	provider: ProviderId,
	path = modelsFilePath(),
): CatalogPersistence {
	return {
		async load() {
			return sanitizeSnapshot((await readCatalogFile(path))[provider]);
		},
		async save(snapshot) {
			await updateCatalogFile(path, (store) => {
				store[provider] = snapshot;
				return true;
			});
		},
		async clear() {
			await updateCatalogFile(path, (store) => {
				if (store[provider] === undefined) {
					return false;
				}
				delete store[provider];
				return true;
			});
		},
	};
}

/**
 * 既定ではない 1 アカウントのカタログキャッシュを永続化する
 *
 * プロバイダーの項目は
 * 既定アカウント用であり、それ以外のアカウントのスナップショットは `accounts[provider][account]` に個別に保存する
 * そのため、既定のログインが使えなくても、有効な別アカウントのカタログは再起動やネットワーク障害で失われない
 *
 * @param provider - プロバイダールート
 * @param account - 正規のアカウントキー
 * @param path - ストアファイルのパス
 *   既定値は {@link modelsFilePath}
 * @returns {@link ModelCatalogCache} の永続化フック
 */
export function accountCatalogStore(
	provider: ProviderId,
	account: string,
	path = modelsFilePath(),
): CatalogPersistence {
	return {
		async load() {
			const section = accountSection(await readCatalogFile(path), provider);
			return section !== undefined && Object.hasOwn(section, account)
				? sanitizeSnapshot(section[account])
				: undefined;
		},
		async save(snapshot) {
			await updateCatalogFile(path, (store) => {
				const accounts = isRecord(store.accounts) ? store.accounts : {};
				const section = {
					...accountSection(store, provider),
					[account]: snapshot,
				};
				store.accounts = { ...accounts, [provider]: section };
				return true;
			});
		},
		async clear() {
			await updateCatalogFile(path, (store) => {
				const section = accountSection(store, provider);
				if (section === undefined || !Object.hasOwn(section, account)) {
					return false;
				}
				const rest = { ...section };
				delete rest[account];
				store.accounts = {
					...(isRecord(store.accounts) ? store.accounts : {}),
					[provider]: rest,
				};
				return true;
			});
		},
	};
}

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
type ModelDefaultMap = Readonly<Record<string, string>>;

/**
 * プロバイダールートとモデルごとの既定値の対応
 */
type ModelDefaults = Readonly<Partial<Record<ProviderId, ModelDefaultMap>>>;

/**
 * 既定値ファイルの絶対パス
 *
 * @returns 既定値ファイルの絶対パス
 */
function modelDefaultsFilePath(): string {
	return dshHomePath("plugins", "subscriptions", "model-defaults.json");
}

const EMPTY: ModelDefaults = Object.freeze({});

/**
 * すべての利用元（アダプターと RPC）が読み取るメモリ上のスナップショット
 */
let current: ModelDefaults = EMPTY;

/**
 * 必要になった時点で、プロセスごとに一度だけファイルを読み込む処理
 */
let ready: Promise<Error | undefined> | undefined;

/**
 * 書き込みはすべて直列化する
 */
let writeChain: Promise<void> = Promise.resolve();

/**
 * 永続化されたプロバイダー 1 件分の設定を検証する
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
 */
async function loadFile(path: string): Promise<Error | undefined> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") {
			return undefined;
		}
		throw error;
	}
	try {
		const { defaults, dropped } = sanitizeDefaults(parseJsonText(text));
		current = defaults;
		if (dropped.length > 0) {
			return new Error(
				`subscriptions model defaults: ${dropped.length} malformed entr${dropped.length === 1 ? "y" : "ies"} skipped (${dropped.join(", ")}); fix or delete the file`,
			);
		}
		return undefined;
	} catch (error) {
		throw new Error(
			`subscriptions model defaults at ${path} are not valid JSON; fix or delete the file`,
			{ cause: error },
		);
	}
}

/**
 * 保存されたモデル既定値を読み込む
 *
 * @returns 読み込みに失敗した場合はそのエラー、正常時は undefined
 *
 * @internal
 */
export function loadModelDefaults(): Promise<Error | undefined> {
	ready ??= loadFile(modelDefaultsFilePath()).catch((error: unknown) =>
		error instanceof Error ? error : new Error(String(error)),
	);
	return ready;
}

/**
 * 所有者だけにアクセスを許可し、スナップショットをアトミックに永続化する
 */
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

/**
 * モデル 1 件に設定された既定の effort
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
	return Object.hasOwn(section, model) ? section[model] : undefined;
}

/**
 * モデル 1 件分の既定の effort を設定または解除し、永続化する
 *
 * @param provider - サブスクリプションのプロバイダールート
 * @param model - API に送るモデル ID
 * @param effort - effort ID
 */
export function setDefaultEffort(
	provider: ProviderId,
	model: string,
	effort: string | undefined,
): Promise<void> {
	const run = writeChain.then(async () => {
		await loadModelDefaults();
		const section = { ...current[provider] };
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
		await atomicPersist(frozen, modelDefaultsFilePath());
		current = frozen;
	});
	writeChain = run.catch(() => undefined);
	return run;
}

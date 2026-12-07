/**
 * On-disk discovered-model-catalog cache at
 * `~/.dsh/plugins/subscriptions/models.json` — the durable half of each
 * provider's {@link ModelCatalogCache}. One entry per provider: the last
 * successfully discovered catalog with its fetch time, so capability metadata
 * (reasoning efforts) survives restarts and network failures.
 *
 * Unlike the auth store, this file is a cache: a missing, corrupt, or
 * malformed file silently reads as absent, because the next successful
 * discovery rewrites it. Loads are strictly validated — a malformed entry
 * passed through `resolveModel` would make the harness's metadata validation
 * throw on every call, which is worse than having no fallback at all.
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
 * Absolute path of the catalog store file.
 *
 * @returns `dshHomePath('plugins', 'subscriptions', 'models.json')`.
 */
export function modelsFilePath(): string {
	return dshHomePath("plugins", "subscriptions", "models.json");
}

/**
 * The raw file shape: one unvalidated snapshot per provider (the default
 * account's), plus `accounts[provider][account]` for every other account.
 */
type CatalogFile = Partial<Record<ProviderId, unknown>> & {
	accounts?: unknown;
};

/** The per-account section of the file, or undefined when absent or malformed. */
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
 * Validate one persisted reasoning effort entry.
 *
 * @param entry - the raw effort entry.
 * @param seen - ids already accepted for this model; the new id is added on success.
 * @returns the validated effort, or undefined when malformed or duplicated.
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

/** Validate one persisted reasoning block, or undefined when malformed. */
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
 * Whether an optional field is absent or satisfies a check.
 *
 * @param value - the raw field value.
 * @param check - the validity predicate for a present value.
 * @returns true when the field is absent or valid.
 */
function absentOr(value: unknown, check: (value: unknown) => boolean): boolean {
	return value === undefined || check(value);
}

/** Whether a value is a positive integer. */
function isPositiveInteger(value: unknown): boolean {
	return typeof value === "number" && Number.isInteger(value) && value > 0;
}

/** Whether a value is a positive safe integer. */
function isPositiveSafeInteger(value: unknown): boolean {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/**
 * Whether a model's identity and numeric fields are well-formed.
 *
 * @param raw - the raw persisted model.
 * @returns true when every present field has its expected type and range.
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
 * Whether a model's enum-like and flag fields are well-formed.
 *
 * @param raw - the raw persisted model.
 * @returns true when every present field holds one of its allowed values.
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
 * Validate one persisted Antigravity profile.
 *
 * @param profile - the raw profile.
 * @returns the validated profile, or undefined when malformed.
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
 * A one-key object when the value is present, otherwise an empty object.
 *
 * @typeParam K - the key name.
 * @typeParam V - the value type.
 * @param key - the property to set.
 * @param value - the value, or undefined to omit the property.
 * @returns an object ready to spread into a result.
 */
function present<K extends string, V>(
	key: K,
	value: V | undefined,
): { [P in K]?: V } {
	return value === undefined ? {} : ({ [key]: value } as { [P in K]?: V });
}

/** Validate one persisted model, or undefined when malformed. */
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
 * Validate one persisted snapshot. Strict: any malformed field drops the
 * whole snapshot rather than repairing it — the next successful discovery
 * rewrites the entry anyway.
 *
 * @param value - the raw per-provider file entry.
 * @returns the validated snapshot, or undefined when unusable.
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

/** Read the whole file; missing or unparsable reads as an empty cache. */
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
/** Persist the whole file atomically (tmp file + rename). */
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

/** Serialize snapshot updates so parallel account discoveries cannot erase siblings. */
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
 * Build the durable half of one provider's catalog cache over the shared
 * models.json file. Snapshot mutations are serialized across providers/accounts.
 *
 * @param provider - the provider route keying the file entry.
 * @param path - store file path; defaults to {@link modelsFilePath}.
 * @returns the persistence hooks for {@link ModelCatalogCache}.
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
 * The durable half of one NON-default account's catalog cache. The provider
 * entry belongs to the default account; every other account keeps its own
 * snapshot under `accounts[provider][account]`, so a working secondary login
 * survives restarts and network failures even when the default login is dead.
 *
 * @param provider - the provider route.
 * @param account - the canonical account key.
 * @param path - store file path; defaults to {@link modelsFilePath}.
 * @returns the persistence hooks for {@link ModelCatalogCache}.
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

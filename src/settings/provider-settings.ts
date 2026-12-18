import { readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { dshHomePath } from "@deepseek-ai/dsh-home-paths";
import { parseJsonText } from "../core/json-text.js";
import { PROVIDER_IDS, type ProviderId } from "../core/provider-id.js";
import {
	type Document,
	PROVIDER_TOOLS,
	type PromptCacheTtlSetting,
	type ProviderPreferences,
	type SubagentSpeedTier,
	type SubscriptionTool,
} from "./preferences-types.js";
import { validatePreferences } from "./preferences-validate.js";

/**
 * 有効期限のあるカタログ探索キャッシュとは別に永続化するユーザー設定
 */
export class ProviderSettingsStore {
	private current: Document = { providers: {}, toolHistory: [] };
	private writes: Promise<void> = Promise.resolve();
	private readonly path = dshHomePath(
		"plugins",
		"subscriptions",
		"provider-settings.json",
	);

	constructor() {
		try {
			const raw = parseJsonText(readFileSync(this.path, "utf8")) as Document;
			if (!raw.providers || !Array.isArray(raw.toolHistory)) {
				throw new Error("invalid settings document");
			}
			if (typeof raw.codexNativeCompaction === "boolean") {
				this.current.codexNativeCompaction = raw.codexNativeCompaction;
			}
			for (const provider of PROVIDER_IDS) {
				if (Object.hasOwn(raw.providers, provider)) {
					this.current.providers[provider] = validatePreferences(
						provider,
						raw.providers[provider],
					);
				}
			}
			this.current.toolHistory = raw.toolHistory
				.map((revision) => {
					if (
						!PROVIDER_IDS.includes(revision.provider) ||
						!Number.isSafeInteger(revision.at) ||
						revision.at < 0
					) {
						throw new Error("invalid tool history");
					}
					const tools =
						validatePreferences(revision.provider, { tools: revision.tools })
							.tools ?? {};
					return { at: revision.at, provider: revision.provider, tools };
				})
				.sort((a, b) => a.at - b.at);
		} catch (error) {
			if (
				!(error instanceof Error && "code" in error && error.code === "ENOENT")
			) {
				throw new Error(`Cannot read provider settings at ${this.path}`, {
					cause: error,
				});
			}
		}
	}

	get(provider: ProviderId): ProviderPreferences {
		return structuredClone(this.current.providers[provider] ?? {});
	}

	codexNativeCompaction(fallback: boolean): boolean {
		return this.current.codexNativeCompaction ?? fallback;
	}

	setCodexNativeCompaction(enabled: boolean): Promise<void> {
		const run = this.writes.then(() =>
			this.persist({ ...this.current, codexNativeCompaction: enabled }),
		);
		this.writes = run.catch(() => undefined);
		return run;
	}

	visible(provider: ProviderId, model: string): boolean {
		const selected = this.current.providers[provider]?.visibleModels;
		return selected?.includes(model) ?? true;
	}

	modelName(provider: ProviderId, model: string, fallback: string): string {
		const names = this.current.providers[provider]?.modelDisplayNames;
		return names && Object.hasOwn(names, model)
			? (names[model] ?? fallback)
			: fallback;
	}

	contextWindow(provider: ProviderId, model: string): number | undefined {
		const windows = this.current.providers[provider]?.contextWindows;
		return windows && Object.hasOwn(windows, model)
			? windows[model]
			: undefined;
	}

	subagentSpeed(model: string): SubagentSpeedTier {
		const speeds = this.current.providers.codex?.subagentSpeeds;
		return speeds && Object.hasOwn(speeds, model)
			? (speeds[model] ?? "standard")
			: "standard";
	}

	promptCacheTtl(): PromptCacheTtlSetting | undefined {
		return this.current.providers.claude?.promptCacheTtl;
	}

	providerEnabled(provider: ProviderId): boolean {
		return (
			provider !== "antigravity" ||
			this.current.providers.antigravity?.enabled === true
		);
	}

	toolEnabled(
		provider: ProviderId,
		tool: SubscriptionTool,
		createdAt = Date.now(),
	): boolean {
		let enabled = true;
		for (const revision of this.current.toolHistory) {
			if (revision.at > createdAt) {
				break;
			}
			if (revision.provider === provider) {
				enabled = revision.tools[tool] !== false;
			}
		}
		return enabled;
	}

	private async persist(next: Document): Promise<void> {
		await mkdir(dirname(this.path), { recursive: true });
		const temporary = `${this.path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
		try {
			await writeFile(temporary, JSON.stringify(next, null, 2), {
				mode: 0o600,
			});
			await rename(temporary, this.path);
		} finally {
			await rm(temporary, { force: true });
		}
		this.current = next;
	}

	setProviderEnabled(provider: ProviderId, enabled: boolean): Promise<void> {
		if (provider !== "antigravity") {
			throw new Error("enabled is currently supported only for Antigravity");
		}
		if (typeof enabled !== "boolean") {
			throw new Error("enabled must be a boolean");
		}
		const run = this.writes.then(async () => {
			const next = structuredClone(this.current);
			const current = { ...next.providers[provider] };
			if (enabled) {
				current.enabled = true;
			} else {
				delete current.enabled;
			}
			next.providers[provider] = current;
			await this.persist(next);
		});
		this.writes = run.catch(() => undefined);
		return run;
	}

	set(provider: ProviderId, input: unknown): Promise<void> {
		const preferences = validatePreferences(provider, input);
		const run = this.writes.then(async () => {
			const next = structuredClone(this.current);
			const before = next.providers[provider]?.tools ?? {};
			next.providers[provider] = preferences;
			if (
				PROVIDER_TOOLS[provider].some(
					(tool) =>
						(before[tool] !== false) !== (preferences.tools?.[tool] !== false),
				)
			) {
				next.toolHistory.push({
					at: Date.now(),
					provider,
					tools: preferences.tools ?? {},
				});
			}
			await this.persist(next);
		});
		this.writes = run.catch(() => undefined);
		return run;
	}
}

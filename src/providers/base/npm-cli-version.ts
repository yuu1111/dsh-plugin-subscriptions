import type { FetchFn } from "../../core/async.js";
import { defined } from "../../core/defined.js";
import { proxiedFetch } from "../../core/http.js";

/**
 * 安定版の `major.minor.patch` のみを扱う
 *
 * プレリリースやプラットフォームのタグはクライアントのバージョンに含めない
 */
const STABLE_VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;

/**
 * 安定版の 2 つの `major.minor.patch` バージョンを数値で比較する
 *
 * @param a - 比較元のバージョン
 * @param b - 比較先のバージョン
 * @returns `a` が古ければ負、新しければ正、等しければ 0
 */
export function compareVersions(a: string, b: string): number {
	const left = a.split(".").map(Number);
	const right = b.split(".").map(Number);
	const different = left.findIndex((part, index) => part !== right[index]);
	return different === -1
		? 0
		: defined(left[different], "left[different] is missing") -
				defined(right[different], "right[different] is missing");
}

/**
 * 提示する CLI バージョンの取得元
 *
 * 古い値を判別できるよう、設定画面に表示する
 */
export type CliVersionSource = "npm" | "local" | "fallback" | "config";

/**
 * ルートが提示する CLI のバージョンと、その取得元
 */
export interface CliVersion {
	version: string;
	source: CliVersionSource;
}

/**
 * npm 配布 CLI のバージョン取得設定
 */
export interface NpmCliVersionOptions {
	// Registry metadata of the package's `latest` dist-tag; public, so never send credentials.
	url: string;
	// Names the CLI in lookup errors.
	label: string;

	// The version served until a lookup succeeds, and the floor a looked-up
	// version may never go below. Read once, on first use, so a costly probe
	// (a local CLI's `--version`) never runs for an unused provider.
	floor: () => CliVersion;
	fetchFn?: FetchFn;
	now?: () => number;
	timeoutMs?: number;
}

/**
 * 公式 CLI の最新の安定版を npm から必要になった時点で取得し、結果をプラグイン内で共有する
 * サブスクリプションのエンドポイントは、提示されたクライアントのバージョンで新しいモデルの利用可否を決める
 * 公開済みの CLI のバージョンを提示すれば、CLI の更新ごとにプラグインをリリースしなくても新しいモデルを使える
 */
export class NpmCliVersionCache {
	private presented: CliVersion | undefined;
	// Whether a lookup has finished yet, successfully or not.
	private settled = false;
	private expiresAt = 0;
	private pending: Promise<string> | undefined;
	private readonly fetchFn: FetchFn;
	private readonly now: () => number;
	private readonly timeoutMs: number;

	constructor(private readonly options: NpmCliVersionOptions) {
		this.fetchFn = options.fetchFn ?? proxiedFetch;
		this.now = options.now ?? Date.now;
		this.timeoutMs = options.timeoutMs ?? 5000;
	}

	// A manual catalog refresh also checks for a newly released CLI.
	invalidate(): void {
		this.expiresAt = 0;
	}

	resolve(): Promise<string> {
		if (this.pending !== undefined) {
			return this.pending;
		}
		if (this.presented !== undefined && this.now() < this.expiresAt) {
			return Promise.resolve(this.presented.version);
		}
		this.pending = this.refresh().finally(() => {
			this.pending = undefined;
		});
		return this.pending;
	}

	// The version presented right now, without waiting on the registry;
	// undefined until the first lookup finishes, so a lookup still in flight
	// is never reported as a failed one.
	current(): CliVersion | undefined {
		return this.settled ? this.presented : undefined;
	}

	private async refresh(): Promise<string> {
		this.presented ??= this.options.floor();
		const current = this.presented.version;
		const { url, label } = this.options;
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const lookup = async (): Promise<string> => {
				const response = await this.fetchFn(url, {
					headers: { accept: "application/json" },
					redirect: "error",
					signal: controller.signal,
				});
				if (!response.ok) {
					throw new Error(`${label} version lookup failed`);
				}
				const payload: unknown = await response.json();
				const version = (payload as { version?: unknown } | null)?.version;
				// Ignore prerelease/platform tags and malformed or regressed metadata.
				if (typeof version !== "string" || !STABLE_VERSION.test(version)) {
					throw new Error(`Invalid stable ${label} version`);
				}
				if (compareVersions(version, current) < 0) {
					throw new Error(`Older ${label} version`);
				}
				return version;
			};
			const timeout = new Promise<never>((_, reject) => {
				timer = setTimeout(() => {
					controller.abort();
					reject(new Error(`${label} version lookup timed out`));
				}, this.timeoutMs);
			});
			// Also bounded when an injected transport ignores cancellation.
			this.presented = {
				version: await Promise.race([lookup(), timeout]),
				source: "npm",
			};
			this.expiresAt = this.now() + 6 * 60 * 60_000;
		} catch {
			// Retain last-known good; on first use this is the floor.
			this.expiresAt = this.now() + 5 * 60_000;
		} finally {
			clearTimeout(timer);
			this.settled = true;
		}
		return this.presented.version;
	}
}

/**
 * DSH's session history up to `trackingStartedAt`, folded once and
 * stored per provider as UTC daily totals in `<provider>/pre-tracking.json`.
 *
 * {@link PreTracking} is the side-effect boundary: the one-time background
 * scan through `ctx.sessionQuery`, the atomic write, and the status a
 * reader shows. Nothing here runs on the request path, and reading the
 * status never touches the session history (PRE-ONCE). The pure fold lives in
 * `pre-tracking-fold.ts`.
 */

import { join } from "node:path";
import { dshHomePath } from "@deepseek-ai/dsh-home-paths";
import { parseJsonText } from "../core/json-text.js";
import {
	type TrackedProvider,
	USAGE_DIR_SEGMENTS,
	USAGE_FILES,
	USAGE_LOCK_STALE_MS,
	USAGE_SHUTDOWN_LOCK_WAITS,
	USAGE_TRACKED_PROVIDERS,
} from "./constants.js";
import type { HostSessionLog, HostSessionQuery } from "./host-events.js";
import { PreTrackingFolder } from "./pre-tracking-fold.js";
import { parsePreTracking } from "./schema-parse.js";
import {
	errorCode,
	nodeUsageFileSystem,
	readOptional,
	readUsageMeta,
	sleep,
	type UsageFileSystem,
	usageLock,
	usageLockWaitMs,
	writeAtomic,
} from "./usage-files.js";
import type { PreTrackingTotal, UsageMeta } from "./usage-schema.js";

export type { PreTrackingTotal } from "./usage-schema.js";

/** How a scan failure or a skipped session's reason is told in a warning. */
const FAILURE_REASON = {
	// An error code shown as is: an identifier such as DSH's
	// `SESSION_QUERY_CORRUPT_SESSION` or Node's `ENOENT`. Anything else, and
	// every error message, could carry text from the session log or its path,
	// so it is replaced by {@link unknownReason}.
	codePattern: /^[A-Z][A-Z0-9_]*$/,
	// Also the reason of a scan failure, so it names no cause it cannot know.
	unknownReason: "no error code",
	// The code of the scan's own failure to take a provider's lock, so its warning still says why.
	lockHeld: "USAGE_LOCK_HELD",
} as const;

/** The reason a warning gives for `error`: its code when that is a plain identifier, else a fixed word. */
function failureReason(error: unknown): string {
	const code = errorCode(error);
	return code !== undefined && FAILURE_REASON.codePattern.test(code)
		? code
		: FAILURE_REASON.unknownReason;
}

/**
 * `work`, or a rejection with the abort reason as soon as `signal` aborts.
 * `readSession` takes no signal on either host, so without this an aborted
 * scan would keep waiting for a read it no longer uses; the read itself is
 * left to finish and its result is dropped.
 */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const onAbort = (): void => {
			reject(signal.reason);
		};
		if (signal.aborted) {
			onAbort();
			return;
		}
		signal.addEventListener("abort", onAbort, { once: true });
		work.then(resolve, reject).finally(() => {
			signal.removeEventListener("abort", onAbort);
		});
	});
}

/**
 * What the before-tracking block of one provider shows.
 */
export type PreTrackingStatus =
	// The stored total.
	| { state: "stored"; total: PreTrackingTotal }
	// The provider was cleared: the total is gone for good and never recomputed.
	| { state: "cleared" }
	// "Earlier history not computed yet": the scan has not stored a total yet (PRE-ONCE).
	| { state: "not-computed" }
	// "Earlier history unavailable in this profile": no `sessionQuery` (PRE-HEADLESS).
	| { state: "unavailable" };

/**
 * 事前履歴スキャンの依存と設定
 */
export interface PreTrackingOptions {
	// Resolves the tracking start once the window store has loaded; `undefined` when tracking is disabled (no scan).
	trackingStartedAt: () => Promise<number | undefined>;
	// The usage directory; defaults to `dshHomePath('plugins', 'subscriptions', 'usage')`, resolved at construction.
	dir?: string;
	fs?: UsageFileSystem;
	// The lock clock.
	now?: () => number;
	onWarn?: (message: string) => void;
	lockStaleMs?: number;
}

/**
 * The one-time scan and its stored totals.
 *
 * - A scan starts when `sessionQuery` is attached and some tracked provider
 *   that was never cleared has no total for this tracking start. It reads
 *   every session, folds them, and only then writes, one atomic file per
 *   provider. A session that cannot be read is skipped with a warning
 *  . A scan that fails or is cut short writes nothing, so the next
 *   startup scans again up to the same `trackingStartedAt` (PRE-ONCE).
 * - Each file is written under the provider's lock after re-reading
 *   `meta.json`: a clear writes `clearedAt` before it purges under that
 *   lock, so a total is never written after its clear, and one written just
 *   before is removed by the purge (PRE-CLEAR).
 * - Once every total is stored, no session is read again.
 */
export class PreTracking {
	readonly dir: string;
	private readonly fs: UsageFileSystem;
	private readonly now: () => number;
	private readonly warn: (message: string) => void;
	private readonly lockStaleMs: number;
	private readonly startedAt: () => Promise<number | undefined>;
	// The scan of the attachment that is current, if one is; a newer attachment aborts the older one's.
	private attached: AbortController | undefined;
	private queue: Promise<void> = Promise.resolve();

	constructor(options: PreTrackingOptions) {
		this.dir = options.dir ?? dshHomePath(...USAGE_DIR_SEGMENTS);
		this.fs = options.fs ?? nodeUsageFileSystem;
		this.now = options.now ?? Date.now;
		this.warn = options.onWarn ?? (() => undefined);
		this.lockStaleMs = options.lockStaleMs ?? USAGE_LOCK_STALE_MS;
		this.startedAt = options.trackingStartedAt;
	}

	// The session history became available: run the one-time scan in the
	// background if a total is missing. Never throws; failures are warnings.
	// @returns detach: aborts a running scan (one still reading writes
	//   nothing) and makes the history unavailable again. Its promise resolves
	//   once the scan has stopped, or after the shutdown bound with a warning
	//  : a session read cannot be cancelled on the host and the final
	//   writes wait for locks, so an unbounded wait could hang shutdown.
	attach(query: HostSessionQuery): () => Promise<void> {
		this.attached?.abort();
		const controller = new AbortController();
		this.attached = controller;
		this.queue = this.queue
			.then(() => this.scan(query, controller.signal))
			.catch((error) => {
				if (!controller.signal.aborted) {
					this.warn(
						`earlier usage history could not be computed; retried at the next startup (${failureReason(error)})`,
					);
				}
			});
		return async () => {
			controller.abort();
			if (this.attached === controller) {
				this.attached = undefined;
			}
			const bound = sleep(
				USAGE_SHUTDOWN_LOCK_WAITS * usageLockWaitMs(this.lockStaleMs),
			);
			try {
				const stopped = await Promise.race([
					this.settled().then(() => true),
					bound.then(() => false),
				]);
				if (!stopped) {
					this.warn(
						"earlier usage history scan did not stop in time; it is retried at the next startup if it wrote nothing",
					);
				}
			} finally {
				bound.cancel();
			}
		};
	}

	// Resolves when no scan is running or queued.
	async settled(): Promise<void> {
		for (let queue = this.queue; ; queue = this.queue) {
			await queue;
			if (queue === this.queue) {
				return;
			}
		}
	}

	// The before-tracking block of `provider`. Reads only `meta.json` and the
	// provider's `pre-tracking.json`; never the session history (PRE-ONCE).
	async status(provider: TrackedProvider): Promise<PreTrackingStatus> {
		const meta = await readUsageMeta(this.fs, this.dir).catch(() => undefined);
		if (meta?.clearedAt[provider] !== undefined) {
			return { state: "cleared" };
		}
		const total = await this.readTotal(provider).catch(() => undefined);
		if (
			total !== undefined &&
			(meta === undefined || total.trackingStartedAt === meta.trackingStartedAt)
		) {
			return { state: "stored", total };
		}
		return this.attached === undefined
			? { state: "unavailable" }
			: { state: "not-computed" };
	}

	private path(provider: TrackedProvider): string {
		return join(this.dir, provider, USAGE_FILES.preTracking);
	}

	// The stored total, or `undefined` when there is none or it is invalid.
	private async readTotal(
		provider: TrackedProvider,
	): Promise<PreTrackingTotal | undefined> {
		const text = await readOptional(this.fs, this.path(provider));
		if (text === undefined) {
			return undefined;
		}
		try {
			return parsePreTracking(parseJsonText(text));
		} catch {
			return undefined;
		}
	}

	// The providers still needing a total: tracked, never cleared, and with
	// no valid total folded up to this tracking start. A total for another
	// start (meta.json was recreated) does not count, so it is replaced.
	private async missing(meta: UsageMeta): Promise<TrackedProvider[]> {
		const missing: TrackedProvider[] = [];
		for (const provider of USAGE_TRACKED_PROVIDERS) {
			if (meta.clearedAt[provider] !== undefined) {
				continue;
			}
			const total = await this.readTotal(provider);
			// A version 1 total has no days: it is shown meanwhile, and scanned again
			// so the dashboard gets the daily sums.
			if (
				total?.v !== 2 ||
				total.trackingStartedAt !== meta.trackingStartedAt
			) {
				missing.push(provider);
			}
		}
		return missing;
	}

	private async scan(
		query: HostSessionQuery,
		signal: AbortSignal,
	): Promise<void> {
		const trackingStartedAt = await this.startedAt();
		if (trackingStartedAt === undefined || signal.aborted) {
			return;
		}
		const meta = await readUsageMeta(this.fs, this.dir);
		if (meta === undefined || meta.trackingStartedAt !== trackingStartedAt) {
			return;
		}
		if ((await this.missing(meta)).length === 0) {
			return;
		}
		const fold = new PreTrackingFolder(trackingStartedAt);
		for (const record of await untilAborted(
			query.listSessions(signal),
			signal,
		)) {
			signal.throwIfAborted();
			const log = await this.readOrSkip(query, record.header.id, signal);
			if (log !== undefined) {
				fold.add(log);
			}
		}
		// A read that fails because the history is going away (sessionQuery's
		// persistence binding unloading) is skipped like any other before the
		// abort for that reaches this scan, so a total stored then can miss
		// those sessions for good. Not guarded: no host signal tells such a
		// failure apart, and the window is the few microtasks of an unload.
		signal.throwIfAborted();
		const result = fold.result();
		if (result.unattributed > 0) {
			this.warn(
				`earlier usage history: ${result.unattributed} usage record(s) name no provider and are in no total`,
			);
		}
		if (result.invalid > 0) {
			this.warn(
				`earlier usage history: ${result.invalid} invalid usage record(s) were skipped`,
			);
		}
		// Past this point the fold is complete, so the writes go on even if the
		// plugin is disposed meanwhile (detach waits for them, within its bound).
		for (const provider of USAGE_TRACKED_PROVIDERS) {
			await this.store(provider, {
				v: 2,
				trackingStartedAt,
				days: result.days[provider],
				models: result.totals[provider],
			});
		}
	}

	// One session's log, or `undefined` when it cannot be read: an
	// unreadable or corrupt session is skipped with one warning, and the scan
	// goes on. Failing the scan instead would fail every startup again on the
	// same file, so no total would ever be stored. The warning names the
	// session and the error's code only: DSH's message can quote the log or
	// its path. The id is JSON-quoted, as it comes from the stored header and
	// could hold a line break. An abort is not a read failure and still
	// stops the scan.
	private async readOrSkip(
		query: HostSessionQuery,
		sessionId: string,
		signal: AbortSignal,
	): Promise<HostSessionLog | undefined> {
		try {
			return await untilAborted(query.readSession(sessionId), signal);
		} catch (error) {
			signal.throwIfAborted();
			this.warn(
				`earlier usage history: session ${JSON.stringify(sessionId)} could not be read (${failureReason(error)}) and was skipped; its usage is in no total`,
			);
			return undefined;
		}
	}

	// Write one provider's total under its lock, unless it was cleared or stored meanwhile (another process).
	private async store(
		provider: TrackedProvider,
		total: PreTrackingTotal,
	): Promise<void> {
		const release = await usageLock(
			this.fs,
			this.dir,
			provider,
			this.now,
			this.lockStaleMs,
		).acquire(usageLockWaitMs(this.lockStaleMs));
		if (release === undefined) {
			throw Object.assign(new Error(`the ${provider} usage lock is held`), {
				code: FAILURE_REASON.lockHeld,
			});
		}
		try {
			const meta = await readUsageMeta(this.fs, this.dir);
			if (
				meta === undefined ||
				meta.trackingStartedAt !== total.trackingStartedAt ||
				meta.clearedAt[provider] !== undefined
			) {
				return;
			}
			const stored = await this.readTotal(provider);
			if (
				stored?.v === 2 &&
				stored.trackingStartedAt === total.trackingStartedAt
			) {
				return;
			}
			// Only the days are stored: the model totals are their sum, derived on read.
			const file = {
				v: total.v,
				trackingStartedAt: total.trackingStartedAt,
				days: total.days,
			};
			await writeAtomic(
				this.fs,
				this.path(provider),
				`${JSON.stringify(file, null, 2)}\n`,
			);
		} finally {
			await release();
		}
	}
}

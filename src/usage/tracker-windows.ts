import { scopeField, TrackerBase } from "./tracker-base.js";
import type {
	AccountState,
	EntryKind,
	SeriesState,
	StartSource,
	WindowUsageEntry,
} from "./window-types.js";

/**
 * 系列の開始時刻と開始元
 */
export interface Start {
	startsAt: number;
	startSource: StartSource;
}

/** Entry id format (see `WindowTracker.create`). */
const ENTRY_ID = {
	// Joins the URI-encoded parts, so no part can contain it.
	separator: "/",
	// The `startsAt` part of a Window 0 id, which has no start.
	window0Start: "w0",
	// Precedes the number that tells same-instant entries apart; never produced by URI encoding.
	duplicateMark: "#",
	// The second entry with one base id is `#2`; the first has no suffix.
	firstDuplicate: 2,
} as const;

/**
 * ウィンドウの生成・終了・参照を担う中間クラス
 */
export abstract class WindowsLayer extends TrackerBase {
	// A new open Window 0 counted from `at`; the caller attaches it.
	protected createWindow0(
		state: AccountState,
		kind: EntryKind,
		scope: string | undefined,
		at: number,
	): WindowUsageEntry {
		return this.create(state, {
			kind,
			window0:
				this.clearedAt[state.provider] === undefined
					? "tracking-start"
					: "cleared",
			...scopeField(scope),
			startSource: "first-usage",
			countedFrom: at,
		});
	}

	protected attachWindow0(
		series: SeriesState,
		window0: WindowUsageEntry,
	): void {
		series.window0 = window0.id;
		series.entryIds.push(window0.id);
	}

	// Close the series' Window 0 at `at`, if it has one; the caller opens the first real entry.
	protected closeWindow0(series: SeriesState, at: number): boolean {
		const window0 = this.lookup(series.window0);
		delete series.window0;
		if (window0 === undefined) {
			return false;
		}
		window0.endedAt = at;
		this.close(window0, "closed");
		return true;
	}

	protected openReal(
		state: AccountState,
		series: SeriesState,
		start: Start,
		countedFrom: number,
		reset?: number,
	): WindowUsageEntry {
		const entry = this.create(state, {
			kind: series.kind,
			...scopeField(series.scope),
			...start,
			...(reset === undefined
				? {}
				: { resetsAt: reset, resetRange: [reset, reset] as [number, number] }),
			countedFrom,
		});
		series.anchored = true;
		series.open = entry.id;
		series.entryIds.push(entry.id);
		delete series.lastEnd;
		delete series.turnedAway;
		return entry;
	}

	protected create(
		state: AccountState,
		fields: Omit<
			WindowUsageEntry,
			"v" | "id" | "provider" | "account" | "status" | "models"
		>,
	): WindowUsageEntry {
		// Include the provider, account, kind, scope, startsAt and countedFrom: a
		// window that reopens with the same start (an early reset there and
		// back) must not reuse a drained entry's id, which the store
		// de-duplicates by. Two processes give a chained entry the same id
		// (both parts come from the provider's reset), but not a first real
		// entry or one after an early reset, whose countedFrom is each
		// process's own observation. The store merges identical ids when writing;
		// the usage view can merge different ids describing the same window.
		// The suffix separates same-instant entries still in memory only.
		const base = [
			state.provider,
			state.account,
			fields.kind,
			fields.scope ?? "",
			fields.startsAt ?? ENTRY_ID.window0Start,
			fields.countedFrom,
		]
			.map((part) => encodeURIComponent(String(part)))
			.join(ENTRY_ID.separator);
		let id = base;
		for (let n = ENTRY_ID.firstDuplicate; this.entryById.has(id); n++) {
			id = `${base}${ENTRY_ID.duplicateMark}${n}`;
		}
		const entry: WindowUsageEntry = {
			v: 1,
			id,
			provider: state.provider,
			account: state.account,
			status: "open",
			models: {},
			...fields,
		};
		this.entryById.set(id, entry);
		return entry;
	}

	protected lookup(id: string | undefined): WindowUsageEntry | undefined {
		return id === undefined ? undefined : this.entryById.get(id);
	}

	protected openEntry(series: SeriesState): WindowUsageEntry | undefined {
		const entry = this.lookup(series.open);
		return entry?.status === "open" ? entry : undefined;
	}

	protected endEarly(
		entry: WindowUsageEntry,
		at: number,
		reason: "detected" | "redemption",
	): void {
		entry.endedAt = at;
		entry.endReason = reason;
		this.close(entry, "ended-early");
	}

	// Mark `entry` closed and queue `onClose` with a copy: the entry may change again before the callback runs.
	protected close(
		entry: WindowUsageEntry,
		status: "closed" | "ended-early",
	): void {
		entry.status = status;
		const notify = this.options.onClose;
		if (notify === undefined) {
			return;
		}
		const closed = structuredClone(entry);
		this.notifications.push(() => {
			notify(closed);
		});
	}
}

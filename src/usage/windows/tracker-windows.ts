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

const ENTRY_ID = {
	separator: "/",
	window0Start: "w0",
	duplicateMark: "#",
	firstDuplicate: 2,
} as const;

/**
 * ウィンドウの生成・終了・参照を担う中間クラス
 */
export abstract class WindowsLayer extends TrackerBase {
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

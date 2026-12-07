/**
 * One parsed SSE event.
 */
export interface SseEvent {
	data: string;
	event?: string;
}

interface SseLineState {
	dataLines: string[];
	eventName: string | undefined;
}

/**
 * 1 行分の SSE を状態へ反映し、イベントが確定したらそれを返す
 *
 * @param line - 改行を除いた 1 行
 * @param state - 蓄積中のデータ行とイベント名
 * @param onActivity - コメント行を受け取ったときの通知
 * @returns 確定したイベント(確定しない行なら undefined)
 */
function applySseLine(
	line: string,
	state: SseLineState,
	onActivity?: () => void,
): SseEvent | undefined {
	if (line.length === 0) {
		const event =
			state.dataLines.length > 0
				? {
						data: state.dataLines.join("\n"),
						...(state.eventName === undefined
							? {}
							: { event: state.eventName }),
					}
				: undefined;
		state.dataLines = [];
		state.eventName = undefined;
		return event;
	}
	if (line.startsWith(":")) {
		onActivity?.();
	} else if (line.startsWith("data:")) {
		state.dataLines.push(line.slice(5).replace(/^ /, ""));
	} else if (line.startsWith("event:")) {
		state.eventName = line.slice(6).replace(/^ /, "");
	}
	return undefined;
}

/**
 * Decode an SSE byte stream into events.
 *
 * @param stream - raw response bytes; reads may split anywhere, including mid-UTF-8 sequence.
 * @param onActivity - called on every received chunk and comment line; drives the idle watchdog.
 * @returns events in arrival order.
 */
export async function* parseSse(
	stream: ReadableStream<Uint8Array>,
	onActivity?: () => void,
): AsyncGenerator<SseEvent> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let pending = "";
	const state: SseLineState = { dataLines: [], eventName: undefined };
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) {
				return;
			}
			onActivity?.();
			pending += decoder.decode(value, { stream: true });
			let newline = pending.indexOf("\n");
			while (newline >= 0) {
				let line = pending.slice(0, newline);
				pending = pending.slice(newline + 1);
				newline = pending.indexOf("\n");
				if (line.endsWith("\r")) {
					line = line.slice(0, -1);
				}
				const event = applySseLine(line, state, onActivity);
				if (event !== undefined) {
					yield event;
				}
			}
		}
	} finally {
		try {
			await reader.cancel();
		} catch {
			/* preserve the original stream outcome */
		}
		reader.releaseLock();
	}
}

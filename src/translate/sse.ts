/**
 * パース済みの SSE イベント1件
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
 * SSE バイトストリームをデコードしてイベントに変換する
 *
 * @param stream - 生のレスポンスバイト列
 *   UTF-8 のバイト列の途中を含め、任意の位置で読み取りが分割されうる
 * @param onActivity - チャンクとコメント行を受け取るたびに呼び出し、無通信状態の監視に使う
 * @returns 到着順のイベント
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

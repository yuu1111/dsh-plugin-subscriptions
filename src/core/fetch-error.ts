/**
 * fetch の失敗を読みやすいメッセージへ整形する
 */

/**
 * 原因チェーンの 1 層(投げられる値は何でもあり得るため緩く読む)
 */
interface FetchErrorLayer {
	errors?: unknown[];
	code?: unknown;
	cause?: unknown;
	message?: unknown;
}

/**
 * 空でなく未登録の文字列だけを末尾に加える
 *
 * @param parts - 追加先の配列
 * @param text - 追加する文字列
 */
function addDistinct(parts: string[], text: string): void {
	if (text !== "" && !parts.includes(text)) {
		parts.push(text);
	}
}

/**
 * AggregateError の各要素のメッセージを重複なく加える
 *
 * @param layer - 原因チェーンの 1 層
 * @param parts - 追加先の配列
 */
function collectAggregateErrors(layer: FetchErrorLayer, parts: string[]): void {
	if (!Array.isArray(layer.errors)) {
		return;
	}
	for (const child of layer.errors) {
		addDistinct(
			parts,
			child instanceof Error && child.message !== ""
				? child.message
				: String(child),
		);
	}
}

/**
 * 原因チェーンの 1 層を表す文字列を作る
 *
 * @param layer - 原因チェーンの 1 層
 * @param node - 層の元の値
 * @returns メッセージとエラーコードを合わせた文字列
 */
function layerText(layer: FetchErrorLayer, node: unknown): string {
	let text = "";
	if (layer instanceof Error) {
		text = layer.message;
	} else if (
		typeof node === "string" ||
		typeof node === "number" ||
		typeof node === "boolean"
	) {
		text = String(node);
	}
	const code = layer.code;
	if (typeof code !== "string" || code === "") {
		return text;
	}
	if (text === "") {
		return code;
	}
	return text.includes(code) ? text : `${text} (${code})`;
}

/**
 * Flatten a fetch failure into a readable message: undici wraps the true
 * cause (`connect ECONNREFUSED ...`) behind a bare "fetch failed", so walk
 * the cause chain and append each distinct layer (up to four, cycle-safe).
 * A hostname resolving to several addresses (e.g. `localhost` → ::1 and
 * 127.0.0.1) fails as an `AggregateError` with an empty message, so its
 * per-address `errors` entries are folded in too.
 *
 * @param error - fetch が投げた値
 * @returns 原因を連結した読みやすいメッセージ
 */
export function describeFetchError(error: unknown): string {
	const parts: string[] = [];
	let node: unknown = error;
	for (
		let depth = 0;
		depth < 4 && node !== undefined && node !== null;
		depth += 1
	) {
		const layer = node as FetchErrorLayer;
		collectAggregateErrors(layer, parts);
		addDistinct(parts, layerText(layer, node));
		const next = layer.cause;
		if (next === undefined || next === null || next === node) {
			break;
		}
		node = next;
	}
	return parts.join(" → ");
}

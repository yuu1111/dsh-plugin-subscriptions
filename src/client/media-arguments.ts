import type { ToolCallBlock } from "@deepseek-ai/dsh-client-ui-conversation/client";

const PROMPT_MAX_LENGTH = 60;

/**
 * ツール呼び出しブロックから生の引数文字列を取り出す
 *
 * @param block - 対象のツール呼び出しブロック
 * @returns 生の引数文字列(なければ undefined)
 */
function rawArguments(block: ToolCallBlock): string | undefined {
	if ("kind" in block) {
		return block.call?.argsRaw;
	}
	return "argsRaw" in block ? block.argsRaw : undefined;
}

/**
 * 生の引数 JSON からプロンプトと参照画像の値を読む
 *
 * @param raw - 生の引数 JSON 文字列
 * @returns プロンプトと参照画像の値(解釈できなければ両方 undefined)
 */
function parseRawArguments(raw: string): {
	prompt: string | undefined;
	references: unknown;
} {
	try {
		const parsed: unknown = JSON.parse(raw);
		if (isFieldMap(parsed)) {
			const fields = parsed;
			const prompt =
				typeof fields.prompt === "string" && fields.prompt !== ""
					? fields.prompt
					: Object.values(fields).find(
							(value): value is string =>
								typeof value === "string" && value !== "",
						);
			return { prompt, references: fields.referenceImages };
		}
	} catch {
		/* Keep the raw line for malformed arguments. */
	}
	return { prompt: undefined, references: undefined };
}

/**
 * 増分引数ビューからプロンプトの先頭部分を読む
 *
 * @param args - 増分引数ビュー
 * @returns プロンプトの先頭部分(なければ undefined)
 */
function promptFromArgs(
	args: NonNullable<ToolCallBlock["args"]>,
): string | undefined {
	const prompt = args.textPrefix("prompt", PROMPT_MAX_LENGTH + 1);
	if (prompt) {
		return prompt;
	}
	for (const key of args.keys()) {
		const candidate = args.textPrefix(key, PROMPT_MAX_LENGTH + 1);
		if (candidate) {
			return candidate;
		}
	}
	return prompt;
}

function isFieldMap(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Read during render: the host republishes preparing calls when observed answers change.
 *
 * @param block - 対象のツール呼び出しブロック
 * @returns プロンプトと参照数
 */
export function mediaArguments(block: ToolCallBlock): {
	prompt: string;
	references: number;
} {
	// Older hosts have only argsRaw, not the incremental argument view.
	const args = block.args as ToolCallBlock["args"] | undefined;
	const raw = rawArguments(block);
	let prompt: string | undefined;
	let references: unknown;
	if (args !== undefined) {
		prompt = promptFromArgs(args);
		references = args.value("referenceImages");
	} else if (raw !== undefined) {
		({ prompt, references } = parseRawArguments(raw));
	}
	const line = (prompt ?? raw ?? "").split("\n", 1)[0] ?? "";
	return {
		prompt:
			line.length > PROMPT_MAX_LENGTH
				? `${line.slice(0, PROMPT_MAX_LENGTH)}…`
				: line,
		references: Array.isArray(references) ? references.length : 0,
	};
}

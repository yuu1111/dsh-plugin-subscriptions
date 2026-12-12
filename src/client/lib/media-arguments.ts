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
 * 増分引数ビューからプロンプトの先頭部分を読む
 *
 * @param args - 増分引数ビュー
 * @returns プロンプトの先頭部分(なければ undefined)
 */
function promptFromArgs(args: ToolCallBlock["args"]): string | undefined {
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

/**
 * 描画時に読み取る
 *
 * 監視対象の応答が変わると、ホストが準備中のツール呼び出しを再配信する
 *
 * @param block - 対象のツール呼び出しブロック
 * @returns プロンプトと参照数
 */
export function mediaArguments(block: ToolCallBlock): {
	prompt: string;
	references: number;
} {
	const { args } = block;
	const references = args.value("referenceImages");
	const line =
		(promptFromArgs(args) ?? rawArguments(block) ?? "").split("\n", 1)[0] ?? "";
	return {
		prompt:
			line.length > PROMPT_MAX_LENGTH
				? `${line.slice(0, PROMPT_MAX_LENGTH)}…`
				: line,
		references: Array.isArray(references) ? references.length : 0,
	};
}

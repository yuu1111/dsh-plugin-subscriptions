/**
 * /fast コマンドの登録に使う、ロケールに応じた説明文を返す関数を作る
 *
 * @param t - 説明文を返す翻訳関数
 * @returns 呼び出すたびに翻訳を引く関数
 */
export function fastCommandDescription(t: () => string): () => string {
	return () => t();
}

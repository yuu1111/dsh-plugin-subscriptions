/**
 * レコードの文字列フィールドを、文字列のときだけ単一キーのオブジェクトとして返す
 *
 * @param record - 読み取り元のレコード
 * @param key - 読み取るキー
 * @returns 文字列ならキーと値だけのオブジェクト、それ以外は空オブジェクト
 */
export function stringField(
	record: Record<string, unknown>,
	key: string,
): { [k: string]: string } {
	const value = record[key];
	return typeof value === "string" ? { [key]: value } : {};
}

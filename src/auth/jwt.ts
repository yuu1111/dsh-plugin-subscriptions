import { isRecord } from "../core/is-record.js";

/**
 * 署名を検証せずに JWT ペイロードをデコードする
 *
 * 用途は、自分で開始した認可コード交換で、プロバイダー自身の TLS チャネルを通じて発行された `id_token` のアカウントクレームの読み取りに限る
 *
 * 認可の判定には一切使わない
 *
 * @param token - コンパクト形式の JWT 文字列
 * @returns 解析したペイロードオブジェクト
 *   トークンが JSON オブジェクトをペイロードに持つ正しい形式の JWT でなければ `undefined`
 */
export function decodeJwtPayload(
	token: string,
): Record<string, unknown> | undefined {
	const parts = token.split(".");
	const encodedPayload = parts[1];
	if (encodedPayload === undefined) {
		return undefined;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(
			Buffer.from(encodedPayload, "base64url").toString("utf8"),
		);
	} catch {
		return undefined;
	}
	return isRecord(parsed) ? parsed : undefined;
}

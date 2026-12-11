import { createHash, randomBytes } from "node:crypto";

/**
 * PKCE の検証子とチャレンジの組
 *
 * トークン交換までは検証子をローカルに保持する
 */
export interface PkcePair {
	verifier: string;
	challenge: string;
}

/**
 * パディングを付けずに Base64url でエンコードする
 *
 * @param buffer - エンコード前のバイト列
 * @returns RFC 4648 §5 に従ったエンコード結果
 */
export function base64url(buffer: Buffer): string {
	return buffer.toString("base64url");
}

/**
 * 新しい PKCE の組（32 バイトの検証子と S256 チャレンジ）を生成する
 *
 * @returns 1 回の認可試行に使う組
 */
export function createPkce(): PkcePair {
	const verifier = base64url(randomBytes(32));
	const challenge = base64url(createHash("sha256").update(verifier).digest());
	return { verifier, challenge };
}

/**
 * OAuth の `state` 向けに、URL に使えるランダムなトークンを生成する（既定は 16 バイト）
 *
 * @param bytes - 乱数のバイト数
 * @returns ランダムなバイト列を base64url でエンコードした文字列
 */
export function randomToken(bytes = 32): string {
	return base64url(randomBytes(bytes));
}

/**
 * Grok の `nonce` パラメーター向けに、ランダムなバイト列を小文字の 16 進数で表す
 *
 * @param bytes - 乱数のバイト数
 *   16 進文字列の長さはその 2 倍
 * @returns ランダムなバイト列を 16 進数でエンコードした文字列
 */
export function randomHex(bytes = 8): string {
	return randomBytes(bytes).toString("hex");
}

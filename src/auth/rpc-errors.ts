/**
 * ペイロードに使用可能なプロバイダー ID がない
 *
 * サーバーの障害ではなく、RPC クライアントのバグ
 */
export class BadRequest extends Error {}

/**
 * エンドポイントが対応していないプロバイダー
 *
 * 該当するのは使用量統計の Copilot
 */
export class Unsupported extends Error {}

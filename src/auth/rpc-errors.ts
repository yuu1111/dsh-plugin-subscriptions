/**
 * ペイロードに使用可能なプロバイダー ID がない
 */
export class BadRequest extends Error {}

/**
 * エンドポイントが対応していないプロバイダー
 */
export class Unsupported extends Error {}

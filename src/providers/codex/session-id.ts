import { createHash, randomUUID } from "node:crypto";

/**
 * 空でないセッション ID が指定されたとき、Codex のセッションヘッダーを同じ値に保つ
 *
 * @param sessionId - DSH のセッション ID
 * @returns Codex のセッションヘッダーに使う UUID
 */
export function deterministicSessionId(sessionId?: string): string {
	if (sessionId === undefined || sessionId.length === 0) {
		return randomUUID();
	}
	const str = String(sessionId);
	if (
		/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
			str,
		)
	) {
		return str;
	}
	const bytes = createHash("sha256").update(str).digest().subarray(0, 16);
	bytes.writeUInt8((bytes.readUInt8(6) & 0x0f) | 0x80, 6);
	bytes.writeUInt8((bytes.readUInt8(8) & 0x3f) | 0x80, 8);
	const hex = bytes.toString("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ClaudeSession } from "./session-types.js";

const PRIMARY_SERVICE = "Claude Code-credentials";

interface RawCreds {
	accessToken?: string;
	refreshToken?: string;
	expiresAt?: number;
	scopes?: string[] | string;
	subscriptionType?: string;
	emailAddress?: string;
}

interface CredentialBlob {
	claudeAiOauth?: RawCreds;
	accessToken?: string;
	refreshToken?: string;
	expiresAt?: number;
	scopes?: string[] | string;
	subscriptionType?: string;
	emailAddress?: string;
}

const DEFAULT_SCOPES =
	"user:profile user:inference user:sessions:claude_code user:mcp_servers";

/**
 * 保存された scopes を空白区切りの文字列へ正規化する
 *
 * @param scopes - 配列、文字列、または未設定の scopes
 * @returns 空白区切りの scopes 文字列
 */
function scopesToString(scopes: RawCreds["scopes"]): string {
	if (Array.isArray(scopes)) {
		return scopes.join(" ");
	}
	if (typeof scopes === "string") {
		return scopes;
	}
	return DEFAULT_SCOPES;
}

function toSession(data: RawCreds): ClaudeSession | undefined {
	if (
		typeof data.accessToken !== "string" ||
		data.accessToken.length === 0 ||
		typeof data.refreshToken !== "string" ||
		data.refreshToken.length === 0 ||
		typeof data.expiresAt !== "number" ||
		!Number.isFinite(data.expiresAt)
	) {
		return undefined;
	}
	return {
		accessToken: data.accessToken,
		refreshToken: data.refreshToken,
		expiresAt: Math.trunc(data.expiresAt),
		scopes: scopesToString(data.scopes),
		...(typeof data.emailAddress === "string"
			? { emailAddress: data.emailAddress }
			: {}),
		...(typeof data.subscriptionType === "string"
			? { subscriptionType: data.subscriptionType }
			: {}),
	};
}

function parseBlob(raw: string): ClaudeSession | undefined {
	let parsed: CredentialBlob;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return undefined;
	}
	return toSession(parsed.claudeAiOauth ?? parsed);
}

function credentialsFilePath(): string {
	return join(
		process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"),
		".credentials.json",
	);
}

function readKeychainRaw(): string | undefined {
	try {
		return execFileSync(
			"/usr/bin/security",
			["find-generic-password", "-s", PRIMARY_SERVICE, "-w"],
			{
				timeout: 3000,
				encoding: "utf8",
				stdio: ["pipe", "pipe", "pipe"],
			},
		).trim();
	} catch {
		return undefined;
	}
}

function readFileRaw(): string | undefined {
	try {
		return readFileSync(credentialsFilePath(), "utf8");
	} catch {
		return undefined;
	}
}

/**
 * 現在の Claude Code セッションを正規の保存先から読み取る
 *
 * macOS のキーチェーンを優先し、取得できなければ認証情報ファイルを参照する
 *
 * @returns 取得した認証情報、見つからなければ undefined
 */
export function readClaudeCodeCredentials(): ClaudeSession | undefined {
	if (process.platform === "darwin") {
		const raw = readKeychainRaw();
		const session = raw !== undefined ? parseBlob(raw) : undefined;
		if (session) {
			return session;
		}
	}
	const raw = readFileRaw();
	return raw !== undefined ? parseBlob(raw) : undefined;
}

function blobMatches(raw: string, expectedAccessToken: string): boolean {
	return parseBlob(raw)?.accessToken === expectedAccessToken;
}

function getKeychainAccountName(): string | undefined {
	try {
		const output = execFileSync(
			"/usr/bin/security",
			["find-generic-password", "-s", PRIMARY_SERVICE],
			{
				timeout: 2000,
				encoding: "utf8",
				stdio: ["pipe", "pipe", "pipe"],
			},
		);
		return /"acct"<blob>="([^"]*)"/.exec(output)?.[1];
	} catch {
		return undefined;
	}
}

/**
 * 既存の未加工データに新しいトークンを反映し、トークンと無関係なフィールドは変更しない
 */
function mergeIntoBlob(
	existingRaw: string,
	next: ClaudeSession,
): string | undefined {
	let parsed: CredentialBlob;
	try {
		parsed = JSON.parse(existingRaw);
	} catch {
		return undefined;
	}
	const target = (parsed.claudeAiOauth ?? parsed) as RawCreds;
	target.accessToken = next.accessToken;
	target.refreshToken = next.refreshToken;
	target.expiresAt = next.expiresAt;
	return JSON.stringify(parsed);
}

/**
 * 更新したセッションを Claude Code 自身の認証情報ストアに書き戻す
 *
 * これにより、`claude` CLI や同じアカウントを使うほかのクライアントも、更新したトークンを参照できる
 * 別のクライアントが先に更新し、保存されているデータが更新前と一致しない場合は何もしない
 *
 * 呼び出し元はすでに readClaudeCodeCredentials でその更新を取得している
 *
 * @param next - 保存する更新済みセッション
 * @param expectedPriorAccessToken - 今回の更新を始めた時点のアクセストークン
 * @returns 書き戻しに成功したかどうか
 */
export function writeBackClaudeCodeCredentials(
	next: ClaudeSession,
	expectedPriorAccessToken: string,
): boolean {
	if (process.platform === "darwin") {
		const raw = readKeychainRaw();
		if (raw === undefined || !blobMatches(raw, expectedPriorAccessToken)) {
			return false;
		}
		const updated = mergeIntoBlob(raw, next);
		if (updated === undefined) {
			return false;
		}
		const account = getKeychainAccountName() ?? PRIMARY_SERVICE;
		try {
			execFileSync(
				"/usr/bin/security",
				[
					"add-generic-password",
					"-s",
					PRIMARY_SERVICE,
					"-a",
					account,
					"-w",
					updated,
					"-U",
				],
				{
					timeout: 2000,
					stdio: "ignore",
				},
			);
			return true;
		} catch {
			return false;
		}
	}
	const path = credentialsFilePath();
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch {
		return false;
	}
	if (!blobMatches(raw, expectedPriorAccessToken)) {
		return false;
	}
	const updated = mergeIntoBlob(raw, next);
	if (updated === undefined) {
		return false;
	}
	try {
		const dir = dirname(path);
		if (!existsSync(dir)) {
			mkdirSync(dir, { recursive: true, mode: 0o700 });
		}
		writeFileSync(path, updated, { encoding: "utf8", mode: 0o600 });
		chmodSync(path, 0o600);
		return true;
	} catch {
		return false;
	}
}

/**
 * Claude セッションを更新する
 *
 * OAuth エンドポイントを呼び出す前に、`claude` CLI やほかのクライアントが更新した新しいトークンが Claude Code 自身の認証情報ストアにないか確かめる
 * 自分で更新した場合は同じストアへ書き戻し、同じアカウントを使うすべてのクライアントで認証情報を揃える
 *
 * @param session - TokenManager が更新を求めるセッション
 * @param doRefresh - OAuth のリフレッシュトークングラントを実行するネットワーク呼び出し
 * @returns 取得できる最新のセッション
 */
export async function refreshClaudeSynced(
	session: ClaudeSession,
	doRefresh: (session: ClaudeSession) => Promise<ClaudeSession>,
): Promise<ClaudeSession> {
	const fromSource = readClaudeCodeCredentials();
	const base =
		fromSource !== undefined && fromSource.accessToken !== session.accessToken
			? fromSource
			: session;
	if (base.expiresAt > Date.now() + 60_000) {
		return base;
	}
	const next = await doRefresh(base);
	writeBackClaudeCodeCredentials(next, base.accessToken);
	return next;
}

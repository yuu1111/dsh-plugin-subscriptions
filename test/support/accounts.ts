import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach } from "node:test";
import { authFilePath } from "../../src/auth/store-read.js";
import { isRecord } from "../../src/core/is-record.js";
import type { ProviderId } from "../../src/core/provider-id.js";
import { AccountTokenManager } from "../../src/providers/base/accounts.js";

let active: { home: string; previous: string | undefined } | undefined;

afterEach(() => {
	if (!active) {
		return;
	}
	const { home, previous } = active;
	active = undefined;
	if (previous === undefined) {
		delete process.env.DSH_HOME;
	} else {
		process.env.DSH_HOME = previous;
	}
	rmSync(home, { recursive: true, force: true });
});

/**
 * 同じテスト内のプロバイダーごとにホームを分けると、最後の設定がほかのアカウントを隠してしまう
 *
 * @returns テスト終了時に破棄するホーム
 */
export function accountHome(): string {
	if (!active) {
		active = {
			home: mkdtempSync(join(tmpdir(), "subscription-accounts-")),
			previous: process.env.DSH_HOME,
		};
		process.env.DSH_HOME = active.home;
	}
	return active.home;
}

/**
 * 既存プロバイダーのアカウントを消さずに、指定された組の初期状態を用意する
 *
 * @typeParam S - セッションの型
 * @param provider - 対象プロバイダー
 * @param accounts - キーごとの初期セッション
 * @param refresh - トークン更新時の応答
 * @returns 一時ホームの認証ストアを使うマネージャー
 */
export function fixtureAccounts<
	S extends { accessToken: string; refreshToken: string; expiresAt: number },
>(
	provider: ProviderId,
	accounts: Record<string, S>,
	refresh: (session: S) => Promise<S> = async (session) => session,
): AccountTokenManager<S> {
	const home = accountHome();
	const path = authFilePath();
	assert.equal(path, join(home, "plugins", "subscriptions", "auth.json"));
	mkdirSync(dirname(path), { recursive: true });
	const store: unknown = existsSync(path)
		? JSON.parse(readFileSync(path, "utf8"))
		: {};
	assert.ok(isRecord(store));
	store[provider] = { default: Object.keys(accounts)[0], accounts };
	writeFileSync(path, JSON.stringify(store), { mode: 0o600 });
	return new AccountTokenManager<S>({
		provider,
		displayName: "Test",
		makeOptions: () => ({ preemptMs: 0, refresh, isPermanent: () => false }),
		onAccountRemoved: (account) =>
			assert.fail(`unexpected removal: ${account}`),
	});
}

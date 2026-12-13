import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

/**
 * 実環境の履歴と混在させないため、保存処理が完了するまで一時ホームを維持する
 *
 * @param t - ホームを隔離するテスト
 * @param dispose - 削除前に完了させる保存処理
 * @returns 隔離された使用量ディレクトリ
 */
export async function usageHome(t: TestContext, dispose?: () => Promise<void>) {
	const previous = process.env.DSH_HOME;
	const home = await mkdtemp(join(tmpdir(), "subscriptions-usage-"));
	process.env.DSH_HOME = home;
	t.after(async () => {
		try {
			await dispose?.();
		} finally {
			if (previous === undefined) {
				delete process.env.DSH_HOME;
			} else {
				process.env.DSH_HOME = previous;
			}
			await rm(home, { recursive: true, force: true });
		}
	});
	return join(home, "plugins", "subscriptions", "usage");
}

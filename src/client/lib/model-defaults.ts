import type {
	ModelDefaultView,
	ProviderStatus,
	SubscriptionProvider,
} from "../types.js";
import { PROVIDERS } from "./providers.js";

/**
 * 既定の努力度の一覧を展開したとき、名前の絞り込み欄を表示するモデル数のしきい値
 *
 * この数を超えなければ一覧を見渡せるため、絞り込み欄は出さない
 */
export const MODEL_FILTER_THRESHOLD = 8;

/**
 * プロバイダーごとの折りたたみ可能な既定の努力度セクションに表示する内容
 */
export interface ModelDefaultsView {
	// Models with reasoning levels, after the name filter — one row each.
	shown: ModelDefaultView[];
	// Models with reasoning levels before filtering (the header total).
	total: number;
	// How many of those carry a user override (the header count).
	overridden: number;
	// Models without reasoning levels: one count line, never a row each.
	withoutEfforts: number;
	// Whether the list is long enough to deserve a filter box.
	showFilter: boolean;
}

/**
 * プロバイダーのカタログと絞り込みの入力から、既定の努力度セクションの表示内容を組み立てる
 * 折りたたみ時の見出しに出す件数と絞り込みを DOM なしでテストできるよう、純粋関数にする
 * 努力度の段階が公開されているモデルだけを行に表示し、残りは件数だけを 1 行にまとめる
 * 表示名またはモデル ID で絞り込む
 *
 * @param models - プロバイダーのカタログにあるモデル
 *   読み込み中は undefined
 * @param filter - 絞り込み欄の入力値（ここで前後の空白を除いて小文字にする）
 * @returns セクションに表示する行と、見出しに表示する件数
 */
export function deriveModelDefaultsView(
	models: readonly ModelDefaultView[] | undefined,
	filter: string,
): ModelDefaultsView {
	const all = models ?? [];
	const withEfforts = all.filter((model) => model.efforts.length > 0);
	const query = filter.trim().toLowerCase();
	const shown =
		query === ""
			? withEfforts
			: withEfforts.filter(
					(model) =>
						model.name.toLowerCase().includes(query) ||
						model.id.toLowerCase().includes(query),
				);
	return {
		shown,
		total: withEfforts.length,
		overridden: withEfforts.filter((model) => model.configured !== undefined)
			.length,
		withoutEfforts: all.length - withEfforts.length,
		showFilter: withEfforts.length > MODEL_FILTER_THRESHOLD,
	};
}

/**
 * 既定の努力度を取得するかどうかの判定に使う入力（{@link shouldFetchModelDefaults} を参照）
 */
export interface ModelDefaultsFetchInput {
	// Providers that currently have at least one account.
	loggedIn: readonly SubscriptionProvider[];
	// Providers whose disclosure is open.
	open: readonly SubscriptionProvider[];
	// The account signature the last completed fetch was answered for.
	loadedFor: string | undefined;
	// The account signature of the current status snapshot.
	signature: string;
	// Whether the last attempt failed (a failure latches until Retry).
	failed: boolean;
}

/**
 * 既定の努力度のカタログを取得または再取得する必要があるか判定する
 *
 * 取得結果が空かどうかではなく、*取得を試みた時点*のシグネチャで判断する
 * `config.providers` で対象が絞られている場合や、一時的にカタログを利用できない場合は、
 * 空の応答も正当な結果だからだ
 *
 * 空を未取得とみなすと、この副作用が実行され続ける
 * シグネチャにはアカウントも含めるため、別のプロバイダーにログインすると再取得し、
 * そのカードに古い結果を残さない
 *
 * @param input - 判定に必要な入力
 * @returns 呼び出し元が取得を始めるべきなら true
 */
export function shouldFetchModelDefaults(
	input: ModelDefaultsFetchInput,
): boolean {
	if (input.failed) {
		return false;
	}
	if (input.loggedIn.length === 0) {
		return false;
	}
	// Only an open disclosure pays for the per-model live resolve.
	if (!input.open.some((provider) => input.loggedIn.includes(provider))) {
		return false;
	}
	return input.loadedFor !== input.signature;
}

/**
 * カタログの応答が依存するアカウントのシグネチャ
 *
 * アカウントが増減してシグネチャが変わると前回の応答は古くなるため、次にセクションを開いたときに再取得する
 *
 * @param statuses - プロバイダーごとの状態スナップショット
 * @returns アカウントが同じならレンダー間で変わらないシグネチャ文字列
 */
export function modelDefaultsSignature(
	statuses: Partial<Record<SubscriptionProvider, ProviderStatus>>,
): string {
	return PROVIDERS.map(
		({ id }) =>
			`${id}:${(statuses[id]?.accounts ?? [])
				.map((account) => account.key)
				.sort()
				.join(",")}`,
	).join("|");
}

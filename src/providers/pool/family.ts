/**
 * 同じサブスクリプション内でアカウントを振り分ける
 *
 * モデル選択欄には、
 * プロトコル上の ID で重複を除いた全アカウントのカタログを表示する
 * 2 つ以上のアカウントが提供するモデルはその間でフェイルオーバーし、1 つだけが提供するモデルはそのアカウントへ送る
 * プール専用の識別子は追加せず、プロバイダーをまたいだ統合もしない
 */

import type { LlmModelInfo } from "@deepseek-ai/dsh-llm";
import type { ProviderId } from "../../core/provider-id.js";

/**
 * プールメンバー 1 件
 *
 * プロバイダー、アカウント、モデルを特定したルート
 */
export interface PoolMemberRef {
	provider: ProviderId;
	// Account key; omitted in configured members to mean "the default account".
	account?: string;
	model: string;
}

/**
 * 設定を間接参照せずにアカウントを特定できる、解決済みのメンバー
 */
export type ConcretePoolMember = PoolMemberRef & { account: string };

/**
 * プール 1 件
 *
 * メンバーと、モデル選択欄に表示するメタデータを持つ
 */
export interface PoolDefinition {
	members: PoolMemberRef[];
	// Display name of the catalog entry (account pools) or the pool id (extras).
	name?: string;
	// Description of the catalog entry, when the pool borrowed one.
	description?: string;

	// When true, the pool is an extra picker entry (a configured tier). Account
	// pools leave this unset so they reuse the provider's existing catalog row.
	extra?: boolean;
}

/**
 * アカウント自身の認証情報で取得したカタログ
 */
export interface AccountCatalog {
	account: string;
	models: readonly LlmModelInfo[];
}

/**
 * アカウントプールの集約に使う 1 プロバイダー分の情報
 */
export interface ProviderPoolSource {
	// Per-account catalogs, default first. A model pools only the accounts that list it.
	catalogs: readonly AccountCatalog[];
}

/**
 * 1 プロバイダーの 1 モデル分のプールを識別するマップキー
 *
 * モデル ID だけではプロバイダー間で重複する
 *
 * @param provider - プロバイダー ID
 * @param model - モデル ID
 * @returns プールのキー
 */
export function poolKey(provider: string, model: string): string {
	return `${provider}/${model}`;
}

/**
 * 1 プロバイダーのアカウント別カタログを、モデル ID ごとのメンバーへまとめる
 *
 * @param provider - プロバイダー ID
 * @param source - アカウント別のカタログ
 * @returns モデル ID → メンバーと代表のモデル情報
 */
function groupMembersByModel(
	provider: ProviderId,
	source: ProviderPoolSource,
): Map<string, { members: PoolMemberRef[]; info: LlmModelInfo }> {
	const byModel = new Map<
		string,
		{ members: PoolMemberRef[]; info: LlmModelInfo }
	>();
	for (const catalog of source.catalogs) {
		for (const model of catalog.models) {
			let entry = byModel.get(model.id);
			if (entry === undefined) {
				entry = { members: [], info: model };
				byModel.set(model.id, entry);
			}
			entry.members.push({
				provider,
				account: catalog.account,
				model: model.id,
			});
		}
	}
	return byModel;
}

/**
 * プロバイダーごとにアカウントルートを作る
 *
 * モデル ID ごとに、そのモデルを提供するアカウントをまとめる
 * 2 つ以上ならフェイルオーバーし、1 つだけならそのアカウントに固定する
 * たとえば、Max 専用のモデルを Plus アカウントに送ることはない
 * モデル選択欄には統合したカタログを表示する
 *
 * ログアウトによって提供元が 1 つになっても、
 * 同じモデル ID を使い続け、残ったアカウントに固定する
 *
 * @param sources - アカウント別のカタログ
 *   アカウントのないプロバイダーには項目がなく、
 *   プールに入らない
 * @returns `provider/model` → プール定義（追加の項目としては表示しない）
 */
export function buildAccountPools(
	sources: Partial<Record<ProviderId, ProviderPoolSource>>,
): Map<string, PoolDefinition> {
	const pools = new Map<string, PoolDefinition>();
	for (const [provider, source] of Object.entries(sources) as [
		ProviderId,
		ProviderPoolSource,
	][]) {
		for (const [id, { members, info }] of groupMembersByModel(
			provider,
			source,
		)) {
			pools.set(poolKey(provider, id), {
				members,
				...(info.name === undefined || info.name === id
					? {}
					: { name: info.name }),
				...(info.description === undefined
					? {}
					: { description: info.description }),
			});
		}
	}
	return pools;
}

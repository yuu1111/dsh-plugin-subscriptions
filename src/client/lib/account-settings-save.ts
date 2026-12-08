import type { ConnectionHandle } from "@deepseek-ai/dsh-api-remotes/client";
import type {
	AccountPreferences,
	ProviderPreferences,
} from "../../settings/preferences-types.js";
import type { SubscriptionProvider } from "../types.js";
import type {
	AccountManagerCatalog,
	SettingsDrafts,
} from "./account-manager-state.js";
import { errorText, parseBudget } from "./account-manager-state.js";
import {
	mergeAccountChanges,
	mergeLatestAccounts,
} from "./account-preferences.js";
import { notifyDisplayNameChange } from "./display-name-events.js";
import type { ModelDraft } from "./model-editor-draft.js";
import { callSubscriptionsAuth } from "./subscriptions-rpc.js";
import type { Translate } from "./usage-format.js";

/**
 * 最新の設定へ入力欄とアカウントの変更を重ねて保存用の設定を作る
 *
 * @param base - 最新設定にモデル編集の内容を反映した設定
 * @param latest - 保存直前に読み直した最新の設定
 * @param changes - アカウントごとの未保存の変更
 * @param drafts - 入力欄の値と変更フラグ
 * @returns 保存用の設定
 */
function composeSettings(
	base: ProviderPreferences,
	latest: ProviderPreferences,
	changes: Record<string, AccountPreferences>,
	drafts: SettingsDrafts,
) {
	const {
		displayName: _staleName,
		promptCacheTtl: _staleTtl,
		contextWindow: _staleContext,
		defaultMaxTokens: _staleReserve,
		enabled: _staleEnabled,
		...rest
	} = mergeAccountChanges(base, changes);
	const savedName = drafts.nameDirty
		? drafts.displayName.trim()
		: latest.displayName;
	const savedTtl = drafts.cacheTtlDirty
		? drafts.cacheTtl
		: latest.promptCacheTtl;
	const savedContext = drafts.contextDirty
		? parseBudget(drafts.contextWindow)
		: latest.contextWindow;
	const savedReserve = drafts.reserveDirty
		? parseBudget(drafts.outputReserve)
		: latest.defaultMaxTokens;
	return {
		...rest,
		...(latest.enabled === true ? { enabled: true } : {}),
		...(savedName ? { displayName: savedName } : {}),
		...(savedTtl ? { promptCacheTtl: savedTtl } : {}),
		...(savedContext === undefined ? {} : { contextWindow: savedContext }),
		...(savedReserve === undefined ? {} : { defaultMaxTokens: savedReserve }),
	};
}

/**
 * モデルごとの既定の努力度を順に保存する
 *
 * @param rpc - 接続の RPC
 * @param provider - 対象のプロバイダー
 * @param efforts - 保存するモデルと努力度の一覧
 * @param alive - ダイアログがまだ開いているかの参照
 * @param progress - 保存済み件数の記録先
 * @returns 途中でダイアログが閉じられたら false
 */
async function saveModelEfforts(
	rpc: ConnectionHandle["rpc"],
	provider: SubscriptionProvider,
	efforts: ModelDraft["efforts"],
	alive: { current: boolean },
	progress: { savedEfforts: number },
): Promise<boolean> {
	for (const { model, effort } of efforts) {
		await callSubscriptionsAuth(rpc, "setModelDefault", {
			provider,
			model,
			...(effort ? { effort } : {}),
		});
		progress.savedEfforts++;
		if (!alive.current) {
			return false;
		}
	}
	return true;
}

/**
 * 保存の失敗をユーザー向けのメッセージにする
 *
 * @param error - 捕捉したエラー
 * @param savedEfforts - 失敗までに保存できた努力度の件数
 * @param t - 翻訳関数
 * @returns 表示するメッセージ
 */
function saveFailureMessage(
	error: unknown,
	savedEfforts: number,
	t: Translate,
): string {
	const message = errorText(error);
	return (
		(savedEfforts ? `${t("modelsPartialSave")} ` : "") +
		t("accountsSaveFailed", { message })
	);
}

/**
 * 設定の保存に必要な接続、下書き、変更
 */
export interface PersistRequest {
	rpc: ConnectionHandle["rpc"];
	provider: SubscriptionProvider;
	models: ModelDraft;
	alive: { current: boolean };
	progress: { savedEfforts: number };
	changes: Record<string, AccountPreferences>;
	drafts: SettingsDrafts;
}

/**
 * 努力度の保存、最新設定の読み直し、設定の書き込みを順に行う
 *
 * @param request - 保存に必要な接続、下書き、変更
 * @returns 書き込んだ設定(途中でダイアログが閉じられたら undefined)
 */
async function persistSettings(request: PersistRequest) {
	const { rpc, provider, models, alive, progress, changes, drafts } = request;
	if (
		!(await saveModelEfforts(rpc, provider, models.efforts, alive, progress))
	) {
		return undefined;
	}
	// Re-read before writing: another client may have saved since this
	// dialog loaded, and a stale snapshot must never be written back.
	const latest = await callSubscriptionsAuth<AccountManagerCatalog>(
		rpc,
		"providerSettings",
		{
			provider,
		},
	);
	if (!alive.current) {
		return undefined;
	}
	const base =
		models.settings === undefined
			? latest.settings
			: mergeLatestAccounts(models.settings, latest.settings);
	const settings = composeSettings(base, latest.settings, changes, drafts);
	await callSubscriptionsAuth(rpc, "setProviderSettings", {
		provider,
		settings,
	});
	return settings;
}

/**
 * 設定の保存が画面の状態を操作するためのコールバック
 */
export interface SubmitUi {
	onClose: () => void;
	setSaveError: (message: string) => void;
	setSaving: (saving: boolean) => void;
	saveLock: { current: boolean };
	t: Translate;
}

/**
 * 設定を保存し、結果に応じてダイアログを閉じるかエラーを表示する
 *
 * @param request - 保存に必要な接続、下書き、変更
 * @param ui - 画面の状態を操作するコールバック
 */
export async function submitSettings(
	request: PersistRequest,
	ui: SubmitUi,
): Promise<void> {
	const { alive, progress, provider } = request;
	try {
		const settings = await persistSettings(request);
		if (settings === undefined) {
			return;
		}
		notifyDisplayNameChange(provider, settings.displayName);
		if (alive.current) {
			ui.onClose();
		}
	} catch (error) {
		if (alive.current) {
			ui.setSaveError(saveFailureMessage(error, progress.savedEfforts, ui.t));
		}
	} finally {
		ui.saveLock.current = false;
		if (alive.current) {
			ui.setSaving(false);
		}
	}
}

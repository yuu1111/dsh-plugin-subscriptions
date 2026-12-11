import type { SectionTranslate } from "../components/section/translate.js";
import { en } from "../i18n/en.js";
import type { SubscriptionsKey } from "../i18n/locales.js";
import type {
	LoginResponse,
	ProviderStatus,
	ProxyConfigView,
	ProxyTestResult,
	SubscriptionProvider,
	UsageWindow,
} from "../types.js";
import { isProviderDisabled, PROVIDERS } from "./providers.js";

/**
 * SubscriptionsAuthError かどうかにかかわらず、操作失敗時に表示する文言を返す
 *
 * @param error - 捕捉した例外
 * @returns Error ならそのメッセージ、それ以外は文字列化した値
 */
export function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * `live` にないキーの項目を除いてマップをコピーする
 *
 * @typeParam T - マップの値の型
 * @param map - キーごとの値のマップ
 * @param live - 残すキーの集合
 * @returns 該当エントリがなければ元のマップ、あれば `live` にないキーを除いたコピー
 */
export function dropStale<T>(
	map: Record<string, T>,
	live: ReadonlySet<string>,
): Record<string, T> {
	const stale = Object.keys(map).filter((key) => !live.has(key));
	if (stale.length === 0) {
		return map;
	}
	const next = { ...map };
	for (const key of stale) {
		delete next[key];
	}
	return next;
}

/**
 * `t` が注入されない単独描画では英語辞書を使う
 * スロットの inject では、ロケールに対応する翻訳関数が必ず渡される
 *
 * @param key - 辞書のキー
 * @param params - `{name}` 形式の置換パラメーター
 * @returns パラメーターを差し込んだ文言
 */
export function fallbackTranslate(
	key: SubscriptionsKey,
	params?: Record<string, unknown>,
): string {
	let text: string = en[key];
	for (const [name, value] of Object.entries(params ?? {})) {
		text = text.replaceAll(`{${name}}`, String(value));
	}
	return text;
}

/**
 * プロバイダーの状態を示すドットの色
 *
 * @param status - プロバイダーの最後に報告された状態(未取得なら undefined)
 * @returns 状態に対応する CSS カラー値
 */
export function dotColor(status: ProviderStatus | undefined): string {
	if (isProviderDisabled(status)) {
		return "var(--dsw-alias-label-dimmed)";
	}
	if (status?.busy === true) {
		return "var(--dsw-alias-state-warn-label)";
	}
	if ((status?.accounts.length ?? 0) > 0) {
		return "var(--dsw-alias-state-success-primary)";
	}
	return "var(--dsw-alias-label-dimmed)";
}

/**
 * 接続済みアカウントが 1 件以上あるかを調べる
 *
 * 複数アカウント対応により、
 * ログイン済みかどうかはフラグではなくアカウント一覧から判断するため、
 * その判定にはすべてこの関数を使う
 *
 * @param status - プロバイダーが最後に報告した状態
 *   未取得の場合もある
 * @returns プロバイダーがアカウントを 1 件以上提供していれば true
 */
export function hasAccount(status: ProviderStatus | undefined): boolean {
	return !isProviderDisabled(status) && (status?.accounts.length ?? 0) > 0;
}

/**
 * プロバイダーの状態を示す 1 行の文言
 *
 * @param t - セクションの翻訳関数
 * @param status - プロバイダーが最後に報告した状態
 * @returns ローカライズ済みの状態表示
 */
export function statusText(
	t: SectionTranslate,
	status: ProviderStatus | undefined,
): string {
	if (status === undefined) {
		return t("checking");
	}
	if (isProviderDisabled(status)) {
		return t("antigravityDisabledStatus");
	}
	if (status.busy) {
		return t("loginInProgress");
	}
	if (status.accounts.length > 0) {
		return t("loggedInCount", { count: status.accounts.length });
	}
	return t("notLoggedIn");
}

/**
 * 使用量ウィンドウに、kind・scope・resetsAt と出現回数からなる一意なキーを付ける
 *
 * @param items - 報告された使用量ウィンドウの一覧
 * @returns ウィンドウとそのキーの組の配列
 */
export function keyedUsageWindows(items: readonly UsageWindow[]) {
	const seen = new Map<string, number>();
	return items.map((window) => {
		const base = `${window.kind}:${window.scope ?? ""}:${window.resetsAt ?? ""}`;
		const occurrence = seen.get(base) ?? 0;
		seen.set(base, occurrence + 1);
		return { window, key: `${base}:${occurrence}` };
	});
}

/**
 * 使用量ウィンドウの種別と、名前がある場合はモデルのスコープを示すローカライズ済みラベル
 *
 * @param t - セクションの翻訳関数
 * @param window - 報告された使用量ウィンドウ
 * @returns 例: "5-hour window"、"Weekly · Opus"
 */
export function usageWindowLabel(
	t: SectionTranslate,
	window: UsageWindow,
): string {
	let base = t("usageWindow");
	if (window.kind === "session") {
		base = t("usageSession");
	} else if (window.kind === "weekly") {
		base = t("usageWeekly");
	}
	return window.scope !== undefined && window.scope !== ""
		? `${base} · ${window.scope}`
		: base;
}

/**
 * プロキシ設定カードの状態を示す 1 行の文言
 *
 * @param t - セクションの翻訳関数
 * @param proxy - プロキシ設定の表示用データ(未取得なら undefined)
 * @param loadError - 設定の読み込み失敗メッセージ(なければ undefined)
 * @returns 読み込み失敗・読み込み中・エラー・有効・未設定のいずれかに対応するローカライズ済みの文言
 */
export function proxyStatusText(
	t: SectionTranslate,
	proxy: ProxyConfigView | undefined,
	loadError: string | undefined,
): string {
	if (loadError !== undefined) {
		return t("proxyLoadFailed", { message: loadError });
	}
	if (proxy === undefined) {
		return t("proxyLoading");
	}
	if (proxy.error !== undefined) {
		return t("proxyStatusError", { message: proxy.error });
	}
	if (proxy.enabled) {
		return t("proxyStatusEnabled", { url: proxy.url });
	}
	return t("proxyStatusNone");
}

/**
 * プロキシダイアログのフィードバック行に使う色
 *
 * @param tone - フィードバックの種別(success または error)
 * @returns 種別に対応する CSS カラー値
 */
export function messageColor(tone: "success" | "error"): string {
	return tone === "error"
		? "var(--dsw-alias-state-error-primary)"
		: "var(--dsw-alias-state-success-primary)";
}

/**
 * 使用量の後ろに表示するリセット時刻の文言
 *
 * リセット時刻を過ぎていれば期限切れの印を付ける
 *
 * @param t - セクションの翻訳関数
 * @param window - 報告された使用量ウィンドウ
 * @param now - 現在のエポックミリ秒
 * @returns 使用量の後ろに表示する文言
 *   リセット時刻が不明なら undefined
 */
export function usageResetText(
	t: SectionTranslate,
	window: UsageWindow,
	now: number,
): string | undefined {
	if (window.resetsAt === undefined) {
		return undefined;
	}
	const date = new Date(window.resetsAt).toLocaleString();
	const expired = window.resetsAt <= now ? ` · ${t("quotaExpiredWindow")}` : "";
	return ` · ${t("usageResets", { date })}${expired}`;
}

/**
 * プロキシテストの結果を示す、ローカライズ済みの 1 行の文言
 *
 * @param t - セクションの翻訳関数
 * @param result - 接続テストの結果
 * @returns 成功、直接接続での成功、失敗のいずれかの文言
 */
export function proxyTestText(
	t: SectionTranslate,
	result: ProxyTestResult,
): string {
	if (!result.ok) {
		return t("proxyTestFail", { message: result.error ?? "" });
	}
	const params = {
		status: String(result.status),
		ms: String(result.latencyMs),
	};
	return result.viaProxy
		? t("proxyTestOk", params)
		: t("proxyTestOkDirect", params);
}

/**
 * `proxySet` リクエストのパスワード欄
 *
 * 削除、置き換え、変更なしを扱う
 *
 * @param clear - 保存済みのパスワードを削除するか
 * @param password - 新たに入力したパスワード
 * @returns リクエストにスプレッド構文で展開するフィールド
 */
export function proxyPasswordField(
	clear: boolean,
	password: string,
): { password?: string | null } {
	if (clear) {
		return { password: null };
	}
	if (password !== "") {
		return { password };
	}
	return {};
}

/**
 * プロバイダーの保留中のデバイスフローコードを除く
 *
 * 対象のコードが保存されていなければ同じオブジェクトを返す
 *
 * @typeParam T - 保留中コードの値の型
 * @param codes - プロバイダーごとの保留中のコード
 * @param provider - ログイン試行が終わったプロバイダー
 * @returns 対象プロバイダーを除いたコードの一覧
 */
export function withoutDeviceCode<T>(
	codes: Partial<Record<SubscriptionProvider, T>>,
	provider: SubscriptionProvider,
): Partial<Record<SubscriptionProvider, T>> {
	if (codes[provider] === undefined) {
		return codes;
	}
	const next = { ...codes };
	delete next[provider];
	return next;
}

/**
 * 初回のポーリングより前にキャンセルと手動の代替手順を表示できるよう、応答を待たずにプロバイダーを処理中にする
 *
 * @param statuses - プロバイダーごとの現在の状態
 * @param provider - ログインを開始したプロバイダー
 * @returns 対象プロバイダーを処理中にした状態一覧
 */
export function markProviderBusy(
	statuses: Partial<Record<SubscriptionProvider, ProviderStatus>>,
	provider: SubscriptionProvider,
): Partial<Record<SubscriptionProvider, ProviderStatus>> {
	return {
		...statuses,
		[provider]: {
			accounts: statuses[provider]?.accounts ?? [],
			...statuses[provider],
			busy: true,
		},
	};
}

/**
 * ログイン応答にデバイスフローコードが含まれていれば、そのコードを返す
 *
 * @param response - `login` エンドポイントの応答値
 * @returns コードと認証ページ
 *   単純なリダイレクトの場合は undefined
 */
export function deviceCodeOf(
	response: LoginResponse,
): { userCode: string; verificationUrl: string } | undefined {
	if (typeof response.userCode !== "string" || response.userCode === "") {
		return undefined;
	}
	return {
		userCode: response.userCode,
		verificationUrl: response.authorizeUrl,
	};
}

/**
 * 状態を更新したあとにフォーカスを戻せるよう、プロバイダーパネル内でフォーカス中の要素を取得する
 *
 * @returns フォーカス中の要素とそのプロバイダー
 *   該当しなければ null
 */
export function captureProviderFocus(): {
	element: HTMLElement;
	provider: SubscriptionProvider;
} | null {
	const focused = document.activeElement;
	if (!(focused instanceof HTMLElement)) {
		return null;
	}
	const provider = focused.closest<HTMLElement>("[data-subscription-provider]")
		?.dataset.subscriptionProvider as SubscriptionProvider | undefined;
	return provider ? { element: focused, provider } : null;
}

/**
 * 使用量ダッシュボードを開き、該当する場合は設定パネルを閉じるハンドラー
 *
 * @param openUsageDashboard - layout サービスでページを選ぶ関数
 *   サービスがないホストでは未指定
 * @param embedded - セクションがすでにダッシュボードページ内にあるか
 * @param close - 設定パネルを閉じる関数
 * @returns クリックハンドラー
 *   ここからダッシュボードを開けない場合は undefined
 */
export function dashboardOpener(
	openUsageDashboard: (() => void) | undefined,
	embedded: boolean,
	close: (() => void) | undefined,
): (() => void) | undefined {
	if (openUsageDashboard === undefined || embedded) {
		return undefined;
	}
	return (): void => {
		openUsageDashboard();
		close?.();
	};
}

/**
 * 状態更新でユーザーが操作していたパネルを再描画したあと、フォーカスを戻す
 *
 * @param previous - 更新前にフォーカスがあった要素とそのプロバイダー
 * @param tabs - 元の要素にフォーカスを戻せない場合に使うプロバイダーのタブボタン
 */
export function restoreProviderFocus(
	previous: { element: HTMLElement; provider: SubscriptionProvider } | null,
	tabs: Partial<Record<SubscriptionProvider, HTMLButtonElement>>,
): void {
	if (
		!previous ||
		(document.activeElement !== document.body &&
			document.activeElement !== previous.element)
	) {
		return;
	}
	if (previous.element.isConnected) {
		previous.element.focus();
	} else {
		tabs[previous.provider]?.focus();
	}
}

/**
 * ログイン試行が終わったプロバイダー
 *
 * アカウントが 1 件以上あるか、処理中でなくなったものが該当する
 *
 * @param providers - `status` エンドポイントが返したプロバイダー情報
 * @returns ログイン試行が終わったプロバイダーの ID
 */
export function settledProviders(
	providers: Record<SubscriptionProvider, ProviderStatus>,
): SubscriptionProvider[] {
	return PROVIDERS.map(({ id }) => id).filter(
		(id) => providers[id].accounts.length > 0 || !providers[id].busy,
	);
}

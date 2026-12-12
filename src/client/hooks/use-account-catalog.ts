import type { ConnectionHandle } from "@deepseek-ai/dsh-api-remotes/client";
import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import type { ProviderPreferences } from "../../settings/preferences-types.js";
import type { SubscriptionsKey } from "../i18n/locales.js";
import type { AccountManagerCatalog } from "../lib/accounts/account-manager-state.js";
import {
	errorText,
	focusInAccount,
} from "../lib/accounts/account-manager-state.js";
import { callSubscriptionsAuth } from "../lib/subscriptions-rpc.js";
import type { SubscriptionProvider } from "../types.js";

/**
 * アカウントのカタログを読み込み、選択中のアカウントとフォーカスの復元を管理する
 *
 * @param input - 対象のプロバイダー、接続、アカウント集合の版、ダイアログ要素の参照、下書きの初期化関数、翻訳関数
 * @returns カタログ、選択中のアカウント、タブ要素の参照、読み込み状態、エラー、再読み込み関数
 */
export function useAccountCatalog(input: {
	provider: SubscriptionProvider;
	rpc: ConnectionHandle["rpc"];
	accountsVersion: string | undefined;
	dialog: { current: HTMLDialogElement | null };
	initialize: (settings: ProviderPreferences) => void;
	t: (key: SubscriptionsKey, params?: Record<string, unknown>) => string;
}) {
	const { provider, rpc, accountsVersion, dialog, initialize, t } = input;
	const [selectedAccount, setSelectedAccount] = useState<string>();
	const selectedAccountRef = useRef(selectedAccount);
	selectedAccountRef.current = selectedAccount;
	const tabRefs = useRef<Record<string, HTMLButtonElement>>({});
	const restoreAccountFocus = useRef(false);
	const [catalog, setCatalog] = useState<AccountManagerCatalog>();
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState("");
	const [attempt, setAttempt] = useState(0);
	const refetchKey = `${attempt}:${accountsVersion ?? ""}`;
	const translate = useRef(t);
	translate.current = t;
	const applyCatalog = useCallback(
		(data: AccountManagerCatalog) => {
			initialize(data.settings);
			const previous = selectedAccountRef.current;
			if (
				previous !== undefined &&
				!data.accounts.some((account) => account.key === previous)
			) {
				restoreAccountFocus.current = focusInAccount(previous, tabRefs.current);
				setSelectedAccount(data.accounts[0]?.key);
			} else if (previous === undefined) {
				setSelectedAccount(data.accounts[0]?.key);
			}
			setCatalog(data);
		},
		[initialize],
	);

	useEffect(() => {
		let current = true;
		setLoading(refetchKey !== "");
		setError("");
		void callSubscriptionsAuth<AccountManagerCatalog>(rpc, "providerSettings", {
			provider,
		})
			.then((data) => {
				if (current) {
					applyCatalog(data);
				}
			})
			.catch((error) => {
				if (current) {
					setError(
						translate.current("accountsLoadFailed", {
							message: errorText(error),
						}),
					);
				}
			})
			.finally(() => {
				if (current) {
					setLoading(false);
				}
			});
		return () => {
			current = false;
		};
	}, [provider, rpc, refetchKey, applyCatalog]);
	useLayoutEffect(() => {
		if (catalog === undefined || !restoreAccountFocus.current) {
			return;
		}
		restoreAccountFocus.current = false;
		if (selectedAccount !== undefined && tabRefs.current[selectedAccount]) {
			tabRefs.current[selectedAccount].focus();
		} else {
			dialog.current
				?.querySelector<HTMLButtonElement>("header button")
				?.focus();
		}
	}, [catalog, selectedAccount, dialog]);
	return {
		catalog,
		selectedAccount,
		setSelectedAccount,
		tabRefs,
		loading,
		error,
		retry: () => setAttempt((value) => value + 1),
	};
}

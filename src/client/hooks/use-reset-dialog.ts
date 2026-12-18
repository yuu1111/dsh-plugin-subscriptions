import type { ConnectionHandle } from "@deepseek-ai/dsh-api-remotes/client";
import { useRef, useState } from "react";
import type { ResetConsumeOutcome } from "../../core/codex-reset.js";
import type { AccountResetConfirmation } from "../components/section/ResetConfirmDialog.js";
import type { SectionTranslate } from "../components/section/translate.js";
import { messageOf } from "../lib/section/section-helpers.js";
import { callSubscriptionsAuth } from "../lib/subscriptions-rpc.js";
import { useModalDialog } from "./use-modal-dialog.js";
import type { useProviderUsage } from "./use-provider-usage.js";

/**
 * Codex のリセット確認ダイアログの状態とモーダル制御を保持する
 *
 * @returns 確認内容・進行状態・メッセージ・ダイアログの参照とそれらの setter
 */
export function useResetDialog() {
	const [resetConfirmation, setResetConfirmation] =
		useState<AccountResetConfirmation>();
	const [resetBusy, setResetBusy] = useState(false);
	const [resetAcknowledged, setResetAcknowledged] = useState(false);
	const [resetMessage, setResetMessage] = useState("");
	const [resetAccount, setResetAccount] = useState<string>();
	const resetDialogRef = useRef<HTMLDialogElement>(null);
	useModalDialog(resetDialogRef, resetConfirmation !== undefined);
	const resetInflight = useRef(false);
	return {
		resetConfirmation,
		setResetConfirmation,
		resetBusy,
		setResetBusy,
		resetAcknowledged,
		setResetAcknowledged,
		resetMessage,
		setResetMessage,
		resetAccount,
		setResetAccount,
		resetDialogRef,
		resetInflight,
	};
}

/**
 * リセットクレジットの準備と消費の操作を作る
 *
 * @param options - RPC・翻訳・使用量の再取得関数・{@link useResetDialog} の戻り値
 * @returns リセットの準備関数と消費関数
 */
export function createResetActions(options: {
	rpc: ConnectionHandle["rpc"] | undefined;
	t: SectionTranslate;
	loadUsage: ReturnType<typeof useProviderUsage>["loadUsage"];
	reset: ReturnType<typeof useResetDialog>;
}) {
	const { rpc, t, loadUsage, reset } = options;
	const {
		resetConfirmation,
		setResetConfirmation,
		setResetBusy,
		resetAcknowledged,
		setResetAcknowledged,
		setResetMessage,
		setResetAccount,
		resetInflight,
	} = reset;

	async function prepareReset(account: string): Promise<void> {
		if (!rpc || resetInflight.current) {
			return;
		}
		resetInflight.current = true;
		setResetBusy(true);
		setResetAccount(account);
		setResetConfirmation(undefined);
		setResetMessage("");
		try {
			const result = await callSubscriptionsAuth<
				Omit<NonNullable<typeof resetConfirmation>, "account">
			>(rpc, "prepareReset", { account });
			setResetAcknowledged(false);
			setResetConfirmation({ ...result, account });
		} catch (error) {
			setResetMessage(messageOf(error));
		} finally {
			resetInflight.current = false;
			setResetBusy(false);
		}
	}

	async function consumeReset(): Promise<void> {
		if (
			!rpc ||
			!resetConfirmation ||
			!resetAcknowledged ||
			resetInflight.current
		) {
			return;
		}
		const { account, ticket } = resetConfirmation;
		resetInflight.current = true;
		setResetBusy(true);
		setResetConfirmation(undefined);
		try {
			const { outcome } = await callSubscriptionsAuth<{
				outcome?: ResetConsumeOutcome;
			}>(rpc, "consumeReset", { account, ticket });
			if (outcome === "nothing_to_reset") {
				setResetMessage(t("resetUseNothingToReset"));
			} else if (outcome === "reset") {
				setResetMessage(t("resetUseSuccess"));
			} else {
				setResetMessage(t("resetUseUnconfirmed"));
			}
		} catch (error) {
			setResetMessage(messageOf(error));
		} finally {
			await loadUsage("codex", account, true);
			resetInflight.current = false;
			setResetBusy(false);
		}
	}

	return { prepareReset, consumeReset };
}

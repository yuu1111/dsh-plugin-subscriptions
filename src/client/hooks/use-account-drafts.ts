import { useCallback, useRef, useState } from "react";
import type {
	PromptCacheTtlSetting,
	ProviderPreferences,
} from "../../settings/preferences-types.js";

/**
 * アカウント管理ダイアログの入力欄の下書きと変更フラグを保持する
 *
 * @returns 各入力欄の値と変更フラグ、その更新関数、初回の設定を下書きへ反映する関数
 */
export function useAccountDrafts() {
	const [displayName, setDisplayName] = useState("");
	const [nameDirty, setNameDirty] = useState(false);
	// '' follows the plugin config; otherwise an explicit TTL.
	const [cacheTtl, setCacheTtl] = useState<PromptCacheTtlSetting | "">("");
	const [cacheTtlDirty, setCacheTtlDirty] = useState(false);
	const [contextWindow, setContextWindow] = useState("");
	const [outputReserve, setOutputReserve] = useState("");
	const [contextDirty, setContextDirty] = useState(false);
	const [reserveDirty, setReserveDirty] = useState(false);
	const initialized = useRef(false);
	const initialize = useCallback((settings: ProviderPreferences) => {
		// Keep all drafts when another client connects or disconnects an account.
		if (!initialized.current) {
			setDisplayName(settings.displayName ?? "");
			setCacheTtl(settings.promptCacheTtl ?? "");
			setContextWindow(settings.contextWindow?.toString() ?? "");
			setOutputReserve(settings.defaultMaxTokens?.toString() ?? "");
			initialized.current = true;
		}
	}, []);
	return {
		displayName,
		setDisplayName,
		nameDirty,
		setNameDirty,
		cacheTtl,
		setCacheTtl,
		cacheTtlDirty,
		setCacheTtlDirty,
		contextWindow,
		setContextWindow,
		outputReserve,
		setOutputReserve,
		contextDirty,
		setContextDirty,
		reserveDirty,
		setReserveDirty,
		initialize,
	};
}

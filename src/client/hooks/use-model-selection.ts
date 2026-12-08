import { useEffect, useRef, useState } from "react";
import { retainSubscriptionSelection } from "../lib/usage-badge-display.js";
import type {
	ModelSelection,
	SubscriptionUsageBadgeInjected,
} from "../lib/usage-badge-types.js";

/** How often the badge re-reads the session's current model (model switches arrive only by asking). */
const MODEL_POLL_INTERVAL_MS = 3000;

/**
 * セッションの現在のモデルを定期的に読み、直近のサブスクリプション選択も保持する
 *
 * @param currentModel - 現在のモデルを読む関数
 * @returns 現在の選択と、直近に保持したサブスクリプション選択
 */
export function useModelSelection(
	currentModel: SubscriptionUsageBadgeInjected["currentModel"] | undefined,
): {
	selection: ModelSelection | undefined;
	lastSubscription: ModelSelection | undefined;
} {
	const [selection, setSelection] = useState<ModelSelection | undefined>(
		undefined,
	);
	const [lastSubscription, setLastSubscription] = useState<
		ModelSelection | undefined
	>(undefined);
	// re-render; the model poll mounts once and reads through this ref.
	const currentRef = useRef(currentModel);
	currentRef.current = currentModel;

	useEffect(() => {
		if (currentRef.current === undefined) {
			return;
		}
		let cancelled = false;
		let inflight = false;
		const reload = (): void => {
			const read = currentRef.current;
			if (read === undefined || inflight) {
				return;
			}
			inflight = true;
			void read()
				.then(
					(model) => {
						if (cancelled) {
							return;
						}
						setLastSubscription((previous) =>
							retainSubscriptionSelection(previous, model),
						);
						setSelection(model);
					},
					() => {
						/* keep the last known provider; the next tick retries */
					},
				)
				.finally(() => {
					inflight = false;
				});
		};
		reload();
		const timer = setInterval(reload, MODEL_POLL_INTERVAL_MS);
		return () => {
			cancelled = true;
			clearInterval(timer);
		};
	}, []);
	return { selection, lastSubscription };
}

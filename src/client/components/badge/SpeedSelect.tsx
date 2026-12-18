import type { ConnectionHandle } from "@deepseek-ai/dsh-api-remotes/client";
import type {
	PropsLocale,
	PropsRuntime,
} from "@deepseek-ai/dsh-client-ui-slots";
import type { CSSProperties } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { en } from "../../i18n/en.js";
import type { SubscriptionsKey } from "../../i18n/locales.js";
import { callSubscriptionsAuth } from "../../lib/subscriptions-rpc.js";
import { subscriptionChromeCss } from "../../styles/provider-settings-styles.js";

/**
 * セッション 1 件の速度設定
 */
export type SpeedTier = "standard" | "fast";

/**
 * Node 側と同じ形の `speed` エンドポイントの値
 */
export interface SpeedState {
	tier: SpeedTier;
	fastModels: string[];
}

/**
 * {@link SpeedSelect} の描画に使う表示可否と現在のティア
 */
export interface SpeedSelectState {
	visible: boolean;
	model?: string;
	provider?: string;
	tier: SpeedTier;
}

/**
 * ui-model-selection のサービス `ctx.modelDirectories` に構造を合わせた最小限の型
 */
export interface ModelDirectoriesLike {
	directoryFor(sessionId: string): {
		load(): Promise<{ current: { provider: string; model: string } | null }>;
	};
}

/**
 * {@link SpeedSelect} に注入する依存関係（スロット `inject`、セッションに紐づく）
 */
export interface SpeedSelectInjected {
	loadSpeed: () => Promise<SpeedSelectState>;
	setSpeed: (
		tier: SpeedTier,
		displayedModel?: string,
		displayedProvider?: string,
	) => Promise<boolean>;
}

function speedProvider(provider: string): boolean {
	return provider === "codex" || provider === "claude";
}

/**
 * スロットの描画側が渡すプロパティ
 */
export type SpeedSelectProps = PropsRuntime<"conversation.input.right"> &
	Partial<SpeedSelectInjected> &
	Partial<PropsLocale<"settings.subscriptions">>;

/**
 * 注入用インターフェースの `loadSpeed`
 *
 * @param connection - RPC を持つ接続ハンドル
 * @param models - ホストのモデル選択を遅延解決する関数
 * @param sessionId - 対象セッションの ID
 * @returns `loadSpeed` 関数
 */
export function createSpeedLoader(
	connection: Pick<ConnectionHandle, "rpc">,
	models: () => ModelDirectoriesLike | undefined,
	sessionId: string,
): SpeedSelectInjected["loadSpeed"] {
	return async () => {
		const directories = models();
		const directory = directories?.directoryFor(sessionId);
		const current = (await directory?.load())?.current ?? null;
		const state = await callSubscriptionsAuth<SpeedState>(
			connection.rpc,
			"speed",
			{
				sessionId,
				...(current !== null && speedProvider(current.provider)
					? { model: current.model }
					: {}),
			},
		);
		const visible =
			current !== null &&
			speedProvider(current.provider) &&
			state.fastModels.includes(current.model);
		const latest = (await directory?.load())?.current ?? null;
		if (
			latest?.provider !== current?.provider ||
			latest?.model !== current?.model
		) {
			throw new Error("Model changed while loading speed");
		}
		return {
			visible,
			tier: state.tier,
			...(visible && current
				? { model: current.model, provider: current.provider }
				: {}),
		};
	};
}

/**
 * 注入用インターフェースの `setSpeed`
 *
 * @param connection - RPC を持つ接続ハンドル
 * @param sessionId - 対象セッションの ID
 * @param models - ホストのモデル選択を遅延解決する関数
 * @returns `setSpeed` 関数
 */
export function createSpeedSetter(
	connection: Pick<ConnectionHandle, "rpc">,
	sessionId: string,
	models: () => ModelDirectoriesLike | undefined,
): SpeedSelectInjected["setSpeed"] {
	return async (tier, displayedModel, displayedProvider) => {
		try {
			const directories = models();
			const current =
				directories === undefined
					? null
					: (await directories.directoryFor(sessionId).load()).current;
			if (current === null || !speedProvider(current.provider)) {
				return false;
			}
			if (displayedModel !== undefined && current.model !== displayedModel) {
				return false;
			}
			if (
				displayedProvider !== undefined &&
				current.provider !== displayedProvider
			) {
				return false;
			}
			await callSubscriptionsAuth(connection.rpc, "setSpeed", {
				sessionId,
				tier,
				model: current.model,
			});
			return true;
		} catch {
			return false;
		}
	};
}

/**
 * 注入された `t` がない単独描画時に使う英語の代替辞書
 */
function fallbackTranslate(key: SubscriptionsKey): string {
	return en[key];
}

const TIERS: readonly SpeedTier[] = ["standard", "fast"];

export function fastDescriptionKey(
	provider: string | undefined,
): SubscriptionsKey {
	return provider === "claude"
		? "speedFastDescriptionClaude"
		: "speedFastDescription";
}

/**
 * ホストの状態を読み直す間隔
 */
const POLL_INTERVAL_MS = 3000;

/**
 * コンポーザーの速度切り替え
 */
export function SpeedSelect({ loadSpeed, setSpeed, t }: SpeedSelectProps) {
	const translate = t ?? fallbackTranslate;
	const [state, setState] = useState<SpeedSelectState | null>(null);
	const [open, setOpen] = useState(false);
	const [busy, setBusy] = useState(false);
	const rootRef = useRef<HTMLDivElement | null>(null);
	const loadRef = useRef(loadSpeed);
	loadRef.current = loadSpeed;

	const generation = useRef(0);
	const mounted = useRef(false);
	const refresh = useCallback(async (): Promise<void> => {
		if (!mounted.current) {
			return;
		}
		const id = ++generation.current;
		try {
			const loaded = await loadRef.current?.();
			if (loaded && id === generation.current) {
				setState(loaded);
			}
		} catch {
			/* preserve the last confirmed state; a later poll can retry */
		}
	}, []);
	useEffect(() => {
		if (loadRef.current === undefined) {
			return;
		}
		mounted.current = true;
		let cancelled = false;
		let inflight = false;
		const reload = (): void => {
			const load = loadRef.current;
			if (load === undefined || inflight || cancelled) {
				return;
			}
			inflight = true;
			void refresh().finally(() => {
				inflight = false;
			});
		};
		reload();
		const timer = setInterval(reload, POLL_INTERVAL_MS);
		return () => {
			mounted.current = false;
			++generation.current;
			cancelled = true;
			clearInterval(timer);
		};
	}, [refresh]);

	useEffect(() => {
		if (!open) {
			return;
		}
		const closeOutside = (event: MouseEvent): void => {
			if (!rootRef.current?.contains(event.target as Node)) {
				setOpen(false);
			}
		};
		const closeOnEscape = (event: KeyboardEvent): void => {
			if (event.key === "Escape") {
				event.preventDefault();
				setOpen(false);
			}
		};
		const root = rootRef.current;
		document.addEventListener("mousedown", closeOutside);
		root?.addEventListener("keydown", closeOnEscape);
		return () => {
			document.removeEventListener("mousedown", closeOutside);
			root?.removeEventListener("keydown", closeOnEscape);
		};
	}, [open]);

	if (
		loadSpeed === undefined ||
		setSpeed === undefined ||
		state === null ||
		!state.visible
	) {
		return null;
	}

	const choose = (tier: SpeedTier): void => {
		if (busy) {
			return;
		}
		if (tier === state.tier) {
			setOpen(false);
			return;
		}
		setBusy(true);
		void setSpeed(tier, state.model, state.provider).then(
			(ok) => {
				if (!mounted.current) {
					return;
				}
				setBusy(false);
				if (ok) {
					setOpen(false);
				}
				void refresh();
			},
			() => {
				if (mounted.current) {
					setBusy(false);
					void refresh();
				}
			},
		);
	};

	const show = (): void => {
		setOpen(true);
		void refresh();
	};

	const tierName = (tier: SpeedTier): string =>
		translate(tier === "fast" ? "speedFast" : "speedStandard");
	const tierDescription = (tier: SpeedTier): string =>
		translate(
			tier === "fast"
				? fastDescriptionKey(state.provider)
				: "speedStandardDescription",
		);
	const triggerLabel = `${translate("speed")} · ${tierName(state.tier)}`;

	return (
		<div ref={rootRef} className="dsh-subscription-speed" style={styles.root}>
			<style>{subscriptionChromeCss}</style>
			{open && (
				<div style={styles.menu} role="menu" aria-label={translate("speed")}>
					{TIERS.map((tier) => (
						<button
							key={tier}
							type="button"
							role="menuitemradio"
							aria-checked={tier === state.tier}
							style={styles.item}
							disabled={busy}
							onClick={() => {
								choose(tier);
							}}
						>
							<span style={styles.itemCheck}>
								{tier === state.tier ? "✓" : ""}
							</span>
							<span style={styles.itemText}>
								<span style={styles.itemName}>{tierName(tier)}</span>
								<span style={styles.itemDescription}>
									{tierDescription(tier)}
								</span>
							</span>
						</button>
					))}
				</div>
			)}
			<button
				type="button"
				style={styles.trigger}
				aria-haspopup="menu"
				aria-expanded={open}
				title={triggerLabel}
				disabled={busy}
				onClick={() => {
					if (open) {
						setOpen(false);
					} else {
						show();
					}
				}}
			>
				{triggerLabel}
			</button>
		</div>
	);
}

const styles: Record<string, CSSProperties> = {
	root: { position: "relative", display: "inline-flex" },
	trigger: {
		border: "0.5px solid var(--dsw-alias-border-l3)",
		borderRadius: "var(--dsw-radius-sm, 8px)",
		background: "var(--dsh-subscription-speed-hover, transparent)",
		color: "var(--dsw-alias-label-secondary)",
		font: "inherit",
		fontSize: 12,
		lineHeight: "18px",
		padding: "2px 8px",
		cursor: "pointer",
		whiteSpace: "nowrap",
	},
	menu: {
		position: "absolute",
		bottom: "100%",
		right: 0,
		marginBottom: 4,
		minWidth: 180,
		padding: 4,
		zIndex: 20,
		background: "var(--dsw-specific-menu, var(--dsw-alias-bg-layer-2))",
		border: 0,
		boxShadow: "var(--dsw-elevation-prominent)",
		borderRadius: "var(--dsw-radius-lg, 16px)",
		display: "flex",
		flexDirection: "column",
		gap: 2,
	},
	item: {
		display: "flex",
		alignItems: "flex-start",
		gap: 6,
		width: "100%",
		border: "none",
		borderRadius: "var(--dsw-radius-sm, 8px)",
		background: "var(--dsh-subscription-speed-hover, transparent)",
		padding: "6px 8px",
		cursor: "pointer",
		font: "inherit",
		textAlign: "left",
	},
	itemCheck: {
		width: 14,
		flexShrink: 0,
		fontSize: 12,
		lineHeight: "18px",
		color: "var(--dsw-alias-label-primary)",
	},
	itemText: { display: "flex", flexDirection: "column" },
	itemName: {
		fontSize: 12,
		lineHeight: "18px",
		color: "var(--dsw-alias-label-primary)",
	},
	itemDescription: {
		fontSize: 11,
		lineHeight: "16px",
		color: "var(--dsw-alias-label-tertiary)",
	},
};

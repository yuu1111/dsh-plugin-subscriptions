/**
 * Codex の速度切り替え
 *
 * コンポーザー右側のツール行
 * （`conversation.input.right`）に配置する小さなコントロールで、Codex デスクトップアプリの
 * Speed メニューと同様に、セッションを標準ルーティングと高速（優先）ティアの間で切り替える
 * 選択はセッションごとに Node 側のメモリーに保持し、このコンポーネントには
 * 表示状態だけを保持する
 *
 * 初回の読み込みで、セッションの現在のモデルが Codex で、
 * そのカタログに高速ティアが掲載されていると確認できるまでは、
 * コントロールを描画しない
 *
 * 設定セクションと同様に、すべての色に `--dsw-alias-*` デザイントークンを使う
 * ユーザーに表示する文言はすべて、'settings.subscriptions' 名前空間の
 * ロケールに対応した `t` で取得する
 */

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
 *
 * 標準ルーティングか、高速（優先）ティアを選ぶ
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
	tier: SpeedTier;
}

/**
 * ui-model-selection のサービス `ctx.modelDirectories` に構造を合わせた最小限の型
 * プラグイン間の正式な連携手段は値のインポートではなく Cordis サービスであり、
 * ToolCallOwnerProps と同じ方法で型を合わせている
 *
 * dsh の両系列で同じ構造を使う
 * rc.2 で使っていた `connection.api.sessions.models` による取得は
 * 0.1.2-alpha で `.api` ごと廃止されたため、このサービスに切り替える
 */
export interface ModelDirectoriesLike {
	// Resolve one session's shared model directory (throws for unknown sessions).
	directoryFor(sessionId: string): {
		// Load the directory; `current` is the session's effective model selection.
		load(): Promise<{ current: { provider: string; model: string } | null }>;
	};
}

/**
 * {@link SpeedSelect} に注入する依存関係（スロット `inject`、セッションに紐づく）
 */
export interface SpeedSelectInjected {
	// Load the session's speed state; `visible` false keeps the control hidden.
	loadSpeed: () => Promise<SpeedSelectState>;
	// Set the session's speed tier; resolves false when the write failed.
	setSpeed: (tier: SpeedTier, displayedModel?: string) => Promise<boolean>;
}

/**
 * スロットの描画側が渡すプロパティ
 *
 * フレームワークのセッションキットと InputZone の
 * 所有側の共有プロパティは使わない
 *
 * セッションに紐づく情報はすべて注入用
 * インターフェースから受け取る
 *
 * 注入されたコールバックとロケール情報も含む
 */
export type SpeedSelectProps = PropsRuntime<"conversation.input.right"> &
	Partial<SpeedSelectInjected> &
	Partial<PropsLocale<"settings.subscriptions">>;

/**
 * 注入用インターフェースの `loadSpeed`
 *
 * プラグインが保持する速度設定と、
 * 表示可否を決めるホストの現在のモデル選択を取得する
 *
 * モデルの RPC が
 * 失敗したときは非表示と答えずに例外を送出する
 *
 * 呼び出し側が最後に
 * 取得した状態を保つため、一時的な失敗で切り替えが使えなくなることはない
 *
 * `sessionId` はプレーンな文字列
 *
 * スロットとコマンドのコンテキストは異なる
 * dsh-session でブランド型を付けており、ブランド型が必要なのはサービスとの境界だけである
 *
 * `models` は呼び出しごとに遅延解決する
 *
 * ui-model-selection サービスはこの
 * プラグインの適用後に登録される場合があり、モデル選択スロット自体がないシェルでは
 * 切り替えを非表示のままにする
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
				...(current?.provider === "codex" ? { model: current.model } : {}),
			},
		);
		const visible =
			current !== null &&
			current.provider === "codex" &&
			state.fastModels.includes(current.model);
		// Selection may change while the speed RPC is pending.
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
			...(visible && current ? { model: current.model } : {}),
		};
	};
}

/**
 * 注入用インターフェースの `setSpeed`
 *
 * コンポーネントの処理中状態の制御に使う真偽値を返す
 *
 * @param connection - RPC を持つ接続ハンドル
 * @param sessionId - 対象セッションの ID
 * @param models - ホストのモデル選択を遅延解決する関数
 * @returns `setSpeed` 関数
 */
export function createSpeedSetter(
	connection: Pick<ConnectionHandle, "rpc">,
	sessionId: string,
	models?: () => ModelDirectoriesLike | undefined,
): SpeedSelectInjected["setSpeed"] {
	return async (tier, displayedModel) => {
		try {
			const directories = models?.();
			const current =
				directories === undefined
					? null
					: (await directories.directoryFor(sessionId).load()).current;
			if (models !== undefined && current?.provider !== "codex") {
				return false;
			}
			if (displayedModel !== undefined && current?.model !== displayedModel) {
				return false;
			}
			await callSubscriptionsAuth(connection.rpc, "setSpeed", {
				sessionId,
				tier,
				...(current?.provider === "codex" ? { model: current.model } : {}),
			});
			return true;
		} catch {
			return false; // The control keeps its last confirmed value on load or save failure.
		}
	};
}

/** 注入された `t` がない単独描画時に使う英語の代替辞書 */
function fallbackTranslate(key: SubscriptionsKey): string {
	return en[key];
}

const TIERS: readonly SpeedTier[] = ["standard", "fast"];

// The composer Speed control: a trigger reading `速度 · 快速`/`速度 · 标准`
// that opens a two-row menu (standard/fast with descriptions, check mark on
// the current tier). Mount and every open reload the host state so a model
// switch made since the last open self-corrects.
/**
 * ホストの状態を読み直す間隔
 *
 * モデルの切り替えは問い合わせたときにだけ分かる
 */
const POLL_INTERVAL_MS = 3000;

/**
 * コンポーザーの速度切り替え
 *
 * `速度 · 快速` または `速度 · 标准` と表示し、
 * 開くと説明付きの標準・高速の 2 項目が並ぶ
 *
 * 現在のティアにはチェック印を付ける
 * ホストはモデル切り替えを通知しないため、長めの間隔でポーリングし、
 * 同時に複数の読み込みを行わない
 *
 * 読み込みに失敗しても最後に
 * 取得した状態を保つため、一時的な RPC の失敗で切り替えが使えなくなる
 * ことはない（以前はマウント時にしか読み込まず、復旧できなかった）
 */
export function SpeedSelect({ loadSpeed, setSpeed, t }: SpeedSelectProps) {
	const translate = t ?? fallbackTranslate;
	const [state, setState] = useState<SpeedSelectState | null>(null);
	const [open, setOpen] = useState(false);
	const [busy, setBusy] = useState(false);
	const rootRef = useRef<HTMLDivElement | null>(null);
	// The inject face may be re-evaluated (new callback identities) on re-render;
	// the poll effect mounts once and reads through this ref, so identity churn
	// neither resets the interval nor multiplies in-flight loads.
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
		void setSpeed(tier, state.model).then(
			(ok) => {
				if (!mounted.current) {
					return;
				}
				setBusy(false);
				if (ok) {
					setOpen(false);
				}
				void refresh(); // Read the currently selected model, even when the save concerned another.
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
			tier === "fast" ? "speedFastDescription" : "speedStandardDescription",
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

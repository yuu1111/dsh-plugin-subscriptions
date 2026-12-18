import type { ConnectionHandle } from "@deepseek-ai/dsh-api-remotes/client";
import type { CSSProperties, ReactNode } from "react";
import { useEffect, useId, useState } from "react";
import { callSubscriptionsAuth } from "../../lib/subscriptions-rpc.js";
import { sectionStyles as styles } from "../../styles/section-styles.js";
import type { SectionTranslate } from "../section/translate.js";

export function CodexNativeCompactionSetting({
	rpc,
	t,
	chevron,
	selectStyle,
}: {
	rpc: ConnectionHandle["rpc"];
	t: SectionTranslate;
	chevron: ReactNode;
	selectStyle: CSSProperties | undefined;
}) {
	const id = useId();
	const [enabled, setEnabled] = useState<boolean>();
	const [failed, setFailed] = useState(false);
	const [saving, setSaving] = useState(false);
	const [retry, setRetry] = useState<object>({});
	const method = enabled ? "native" : "standard";

	useEffect(() => {
		let active = true;
		void callSubscriptionsAuth<{ enabled: boolean }>(
			rpc,
			"codexNativeCompaction",
			retry,
		).then(
			(value) => {
				if (active) {
					setEnabled(value.enabled);
				}
			},
			() => {
				if (active) {
					setFailed(true);
				}
			},
		);
		return () => {
			active = false;
		};
	}, [rpc, retry]);

	async function save(next: boolean) {
		setSaving(true);
		setFailed(false);
		try {
			const value = await callSubscriptionsAuth<{ enabled: boolean }>(
				rpc,
				"codexNativeCompaction",
				{ enabled: next },
			);
			setEnabled(value.enabled);
		} catch {
			setFailed(true);
		} finally {
			setSaving(false);
		}
	}

	return (
		<>
			<label htmlFor={id}>{t("codexCompactionMethod")}</label>
			<div className="dsh-subscription-select-wrap">
				<select
					id={id}
					className="dsh-subscription-select"
					style={selectStyle}
					value={enabled === undefined ? "" : method}
					disabled={enabled === undefined || saving}
					onChange={(event) => {
						void save(event.currentTarget.value === "native");
					}}
				>
					<option value="" disabled hidden>
						—
					</option>
					<option value="standard">{t("codexCompactionStandard")}</option>
					<option value="native">{t("codexNativeCompaction")}</option>
				</select>
				{chevron}
			</div>
			{saving && (
				<p role="status" style={styles.statusLine}>
					{t("codexNativeCompactionSaving")}
				</p>
			)}
			{failed && (
				<p role="alert" style={styles.errorLine}>
					{t(
						enabled === undefined
							? "codexNativeCompactionLoadFailed"
							: "codexNativeCompactionSaveFailed",
					)}
				</p>
			)}
			{failed && enabled === undefined && (
				<button
					type="button"
					onClick={() => {
						setFailed(false);
						setRetry({});
					}}
				>
					{t("codexNativeCompactionRetry")}
				</button>
			)}
		</>
	);
}

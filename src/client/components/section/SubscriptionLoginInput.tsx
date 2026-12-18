import { useState } from "react";
import type { SectionTranslate } from "./translate.js";

export function SubscriptionLoginInput(props: {
	provider: "qwen" | "glm";
	defaultGlmStation: "bigmodel" | "zai";
	t: SectionTranslate;
	onLogin: (input: string) => void;
}) {
	const { provider, t, onLogin } = props;
	const [key, setKey] = useState("");
	const [selectedStation, setStation] = useState<string>();
	const station = selectedStation ?? props.defaultGlmStation;
	return (
		<div>
			{provider === "qwen" ? (
				<label>
					{t("qwenApiKey")}{" "}
					<input
						type="password"
						autoComplete="off"
						value={key}
						onChange={(event) => setKey(event.currentTarget.value)}
					/>
				</label>
			) : (
				<label>
					{t("glmStation")}{" "}
					<select
						value={station}
						onChange={(event) => setStation(event.currentTarget.value)}
					>
						<option value="bigmodel">bigmodel.cn</option>
						<option value="zai">z.ai</option>
					</select>
				</label>
			)}
			<button
				type="button"
				disabled={provider === "qwen" && key.trim() === ""}
				onClick={() => {
					onLogin(provider === "qwen" ? key.trim() : station);
					setKey("");
				}}
			>
				{t("login")}
			</button>
		</div>
	);
}

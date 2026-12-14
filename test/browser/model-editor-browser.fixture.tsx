import type {
	ConnectionHandle,
	RpcResult,
} from "@deepseek-ai/dsh-api-remotes/client";
import { createRef } from "react";
import { createRoot } from "react-dom/client";
import {
	ProviderModelEditor,
	type ProviderModelEditorHandle,
} from "../../src/client/components/accounts/ProviderModelEditor.js";
import { en } from "../../src/client/i18n/en.js";
import { providerSettingsCss } from "../../src/client/styles/provider-settings-styles.js";
import { defined } from "../../src/core/defined.js";

const style = document.createElement("style");
style.textContent = providerSettingsCss;
document.head.append(style);

const ref = createRef<ProviderModelEditorHandle>();
const state: Window & { collect?: () => unknown } = window;
state.collect = () => ref.current?.collect();
const rpc = {
	call: async (): Promise<RpcResult<unknown>> => ({
		ok: true,
		value: {
			settings: {
				visibleModels: ["alpha", "gone"],
				modelDisplayNames: { beta: "Aardvark" },
			},
			models: [
				{ id: "beta", name: "Beta" },
				{
					id: "alpha",
					name: "Alpha",
					fastTier: true,
					efforts: [{ id: "high", name: "High" }],
					defaultContextWindow: 100,
					maxContextWindow: 200,
				},
			],
			accounts: [],
			tools: ["image_generate", "video_generate", "web_search", "x_search"],
		},
	}),
};
const rpcHandle = rpc as ConnectionHandle["rpc"];
createRoot(
	defined(
		document.getElementById("root"),
		"document.getElementById('root') is missing",
	),
).render(
	<dialog
		className="dsh-subscription-manager"
		ref={(dialog) => {
			if (dialog && !dialog.open) {
				dialog.showModal();
			}
		}}
		style={{
			width: 900,
			maxWidth: "calc(100vw - 32px)",
			maxHeight: "calc(100dvh - 32px)",
			overflow: "auto",
		}}
	>
		<ProviderModelEditor
			disabled={false}
			globalContextWindow={undefined}
			onDirtyChange={(dirty) => {
				document.body.dataset.dirty = String(dirty);
			}}
			ref={ref}
			provider="codex"
			rpc={rpcHandle}
			t={(key, params) =>
				Object.entries(params ?? {}).reduce(
					(text, [name, value]) => text.replaceAll(`{${name}}`, String(value)),
					en[key],
				)
			}
		/>
	</dialog>,
);

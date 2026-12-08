import { type ComponentProps, useState } from "react";
import { createRoot } from "react-dom/client";
import { ProviderAccountManager } from "../../src/client/components/accounts/ProviderAccountManager.js";
import { en } from "../../src/client/i18n/en.js";
import { zh } from "../../src/client/i18n/zh.js";
import { defined } from "../../src/core/defined.js";

type ManagerProps = ComponentProps<typeof ProviderAccountManager>;

interface FixtureState {
	settings: unknown;
	failSave: boolean;
	saved: unknown[];
	efforts: unknown[];
	models?: unknown;
	accounts?: unknown;
	supportsFast?: boolean;
	preview?: boolean;
	provider?: ManagerProps["provider"];
	locale?: string;
	changeAccounts?: (accounts: unknown) => void;
}

const state = window as Window & FixtureState;
state.settings = { visibleModels: ["alpha"], accounts: {} };
state.failSave = false;
state.saved = [];
state.efforts = [];
const rpc = {
	call: async (
		_channel: string,
		endpoint: string,
		payload: { settings?: unknown },
	) => {
		if (endpoint.endsWith(".setProviderSettings")) {
			if (state.failSave) {
				return { ok: false, error: { message: "Simulated save failure" } };
			}
			state.settings = payload.settings;
			state.saved.push(payload.settings);
			return { ok: true, value: {} };
		}
		if (endpoint.endsWith(".setModelDefault")) {
			state.efforts.push(payload);
			return { ok: true, value: {} };
		}
		return {
			ok: true,
			value: {
				settings: structuredClone(state.settings),
				tools: ["image_generate"],
				models: state.models ?? [
					{
						id: "alpha",
						name: "Alpha",
						fastTier: state.supportsFast !== false,
						efforts: [
							{ id: "low", name: "Low" },
							{ id: "high", name: "High" },
						],
						defaultContextWindow: 272000,
						maxContextWindow: 872000,
					},
					{ id: "beta", name: "Beta" },
				],
				accounts: state.accounts ?? [
					{
						key: "personal",
						label: "personal@example.com",
						models: state.preview
							? [
									{ id: "gpt-5.4", name: "GPT-5.4" },
									{ id: "gpt-5.1-codex", name: "GPT-5.1 Codex" },
								]
							: [
									{ id: "alpha", name: "Alpha" },
									{ id: "beta", name: "Beta" },
								],
					},
					{
						key: "work",
						label: "work@example.com",
						models: state.preview
							? [
									{ id: "gpt-5.4", name: "GPT-5.4" },
									{ id: "gpt-5.1-codex", name: "GPT-5.1 Codex" },
								]
							: [],
						unavailable: !state.preview,
					},
				],
			},
		};
	},
} as ManagerProps["rpc"];

function App() {
	const [open, setOpen] = useState(false);
	const [accountsVersion, setAccountsVersion] = useState(0);
	state.changeAccounts = (accounts: unknown) => {
		state.accounts = accounts;
		setAccountsVersion((value) => value + 1);
	};
	const dictionary = state.locale === "zh" ? zh : en;
	return (
		<>
			<button type="button" onClick={() => setOpen(true)}>
				Manage
			</button>
			{open && (
				<ProviderAccountManager
					provider={state.provider ?? "codex"}
					name={state.provider === "claude" ? "Claude" : "Codex (ChatGPT)"}
					rpc={rpc}
					accountsVersion={String(accountsVersion)}
					onClose={() => setOpen(false)}
					t={(key, params) =>
						Object.entries(params ?? {}).reduce(
							(text, [name, value]) =>
								text.replaceAll(`{${name}}`, String(value)),
							dictionary[key],
						)
					}
				/>
			)}
		</>
	);
}
createRoot(
	defined(
		document.getElementById("root"),
		"document.getElementById('root') is missing",
	),
).render(<App />);

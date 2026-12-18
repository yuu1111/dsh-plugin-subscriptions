import { createRoot } from "react-dom/client";
import { SubscriptionsSection } from "../../src/client/pages/SubscriptionsSection.js";
import { defined } from "../../src/core/defined.js";

interface ProviderState {
	busy: boolean;
	accounts: ReturnType<typeof account>[];
	displayName?: string;
}

interface FixtureState {
	providers: Record<string, ProviderState>;
	releaseStatus: () => void;
	reopenSettings: () => void;
	settleStatus: (fail?: boolean) => void;
	releaseProxy: () => void;
	resetExpiry?: number;
	preparedReset?: unknown;
	consumedReset?: unknown;
	forcedRefresh?: unknown;
}

interface RpcPayload {
	provider: string;
	force?: boolean;
}

const account = (provider: string) => ({
	key: provider,
	account: `${provider}@example.test`,
	isDefault: true,
});

let releaseStatus!: () => void;
let pendingStatus: Promise<boolean> | undefined;
let pendingProxy: Promise<void> | undefined;
const firstStatus = new Promise<void>((resolve) => {
	releaseStatus = resolve;
});
const state: FixtureState = Object.assign(window, {
	providers: {
		codex: { busy: false, accounts: [account("codex")], displayName: "Zulu" },
		claude: {
			busy: false,
			accounts: [account("claude")],
			displayName: "Alpha",
		},
		grok: { busy: false, accounts: [] },
		copilot: { busy: false, accounts: [] },
		antigravity: { busy: false, accounts: [] },
	},
	releaseStatus,
	reopenSettings: () => {
		pendingStatus = new Promise<boolean>((done) => {
			state.settleStatus = (fail = false) => done(fail);
		});
		pendingProxy = new Promise<void>((done) => {
			state.releaseProxy = done;
		});
		render(++generation);
	},
	settleStatus: () => undefined,
	releaseProxy: () => undefined,
});
let statusCalls = 0;

/**
 * 最初の status 応答だけを保留して返す
 *
 * @returns status の応答
 */
async function statusResponse() {
	if (++statusCalls === 1) {
		await firstStatus;
	}
	if (pendingStatus !== undefined && (await pendingStatus)) {
		return { ok: false, error: { message: "Settings status unavailable" } };
	}
	return {
		ok: true,
		value: { providers: structuredClone(state.providers) },
	};
}

/**
 * usage の応答を返し、codex 以外では強制更新の要求を記録する
 *
 * @param payload - usage 呼び出しの引数
 * @returns usage の応答
 */
function usageResponse(payload: RpcPayload) {
	if (payload.provider === "codex") {
		const now = Date.now();
		state.resetExpiry = now + 86_400_000;
		return {
			ok: true,
			value: {
				supported: true,
				credits: { hasCredits: true, unlimited: false, balance: "12.5" },
				plan: "plus",
				windows: [
					{
						kind: "weekly",
						usedPercent: payload.force ? 90 : 47,
						resetsAt: now + 86_400_000,
					},
				],
				resetCredits: [3, 1, 2].map((days) => ({
					id: String(days),
					expiresAt: now + days * 86_400_000,
				})),
			},
		};
	}
	if (payload.force) {
		state.forcedRefresh = payload;
	}
	return { ok: true, value: { supported: true, windows: [] } };
}

const handlers: Record<
	string,
	(payload: RpcPayload) => Promise<unknown> | object
> = {
	status: statusResponse,
	login: (payload) => {
		defined(
			state.providers[payload.provider],
			`Unknown provider: ${payload.provider}`,
		).accounts = [account(payload.provider)];
		return { ok: true, value: { authorizeUrl: "" } };
	},
	logout: (payload) => {
		defined(
			state.providers[payload.provider],
			`Unknown provider: ${payload.provider}`,
		).accounts = [];
		return { ok: true, value: {} };
	},
	proxyGet: async () => {
		await pendingProxy;
		return {
			ok: true,
			value: {
				enabled: true,
				url: "http://proxy.example.test",
				bypass: [],
				passwordSet: false,
			},
		};
	},
	prepareReset: (payload) => {
		state.preparedReset = payload;
		return {
			ok: true,
			value: {
				ticket: "test-ticket",
				expiresAt: Date.now() + 60_000,
				creditExpiresAt: state.resetExpiry,
				weeklyUsedPercent: 90,
				planGroup: "plusBusiness",
				basis: "weekly",
			},
		};
	},
	consumeReset: (payload) => {
		state.consumedReset = payload;
		return { ok: true, value: { outcome: "reset" } };
	},
	usage: usageResponse,
};

const rpc = {
	call: async (_channel: string, method: string, payload: RpcPayload) => {
		const endpoint = method.split(".").at(-1) ?? "";
		const handler = Object.hasOwn(handlers, endpoint)
			? handlers[endpoint]
			: undefined;
		return handler ? await handler(payload) : { ok: true, value: {} };
	},
} as NonNullable<Parameters<typeof SubscriptionsSection>[0]["rpc"]>;
let generation = 0;
const mount = defined(
	document.getElementById("root"),
	"document.getElementById('root') is missing",
);
const root = createRoot(mount);
const render = (key: number) =>
	root.render(
		<SubscriptionsSection
			key={key}
			rpc={rpc}
			embedded={mount.hasAttribute("data-embedded")}
		/>,
	);
render(generation);

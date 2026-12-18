import type { Context } from "@deepseek-ai/cordis";
import {
	credentialKey,
	credentialRef,
	isCredentialRefName,
	resolveCredentialRef,
} from "@deepseek-ai/dsh-credentials";
import { BadRequest, Unsupported } from "../auth/rpc-errors.js";
import { isRecord } from "../core/is-record.js";
import {
	approvedGoogleAiUltraCredentials,
	type GoogleAiUltraConfig,
	type GoogleAiUltraCredentials,
	googleAiUltraClientPair,
} from "../providers/google-ai-ultra/config.js";

const key = credentialKey("dsh-plugin-subscriptions", "google-ai-ultra-oauth");
type Source = "settings" | "yaml" | "environment";
type Selection = { source?: Source; pair?: GoogleAiUltraCredentials };

async function yamlSelection(
	ctx: Context,
	yaml: GoogleAiUltraConfig,
): Promise<Selection> {
	const ref = yaml.clientSecretEnv;
	const secret =
		ref !== undefined && isCredentialRefName(ref)
			? await resolveCredentialRef(ctx, credentialRef(ref))
			: undefined;
	const pair = googleAiUltraClientPair(yaml.clientId, secret);
	return { source: "yaml", ...(pair && { pair }) };
}

export interface GoogleOAuthSettingsView {
	source?: Source;
	configured: boolean;
	writable: boolean;
	overrideSaved: boolean;
	reloadRequired: boolean;
}

export interface GoogleOAuthSettings {
	get(): Promise<GoogleOAuthSettingsView>;
	set(payload: unknown): Promise<void>;
}

export async function openGoogleOAuthSettings(
	ctx: Context,
	yaml: GoogleAiUltraConfig | undefined,
) {
	const store = ctx.get("credentials");
	const select = async (): Promise<Selection> => {
		const saved = await store?.readRecord(key);
		if (saved !== undefined) {
			const data = saved.kind === "grant" ? saved.payload : undefined;
			const pair = isRecord(data)
				? googleAiUltraClientPair(data.clientId, data.clientSecret)
				: undefined;
			return { source: "settings", ...(pair && { pair }) };
		}
		if (yaml?.clientId !== undefined || yaml?.clientSecretEnv !== undefined) {
			return yamlSelection(ctx, yaml);
		}
		const pair = approvedGoogleAiUltraCredentials();
		return pair === undefined ? {} : { source: "environment", pair };
	};
	const safeSelect = async (): Promise<Selection> => {
		try {
			return await select();
		} catch {
			// A credential-provider error may contain values not safe to return over RPC.
			throw new Error("Google OAuth credentials could not be read.");
		}
	};
	const startup = await safeSelect().catch((): Selection => ({}));
	const controller: GoogleOAuthSettings = {
		async get() {
			const current = await safeSelect();
			const writable = store
				? (await store.describeRecord(key).catch(() => ({ writable: false })))
						.writable
				: false;
			return {
				...(current.source && { source: current.source }),
				configured: current.pair !== undefined,
				writable,
				overrideSaved: current.source === "settings",
				reloadRequired:
					current.pair?.clientId !== startup.pair?.clientId ||
					current.pair?.clientSecret !== startup.pair?.clientSecret,
			};
		},
		async set(payload) {
			if (!store) {
				throw new Unsupported("The credential store is unavailable.");
			}
			if (!isRecord(payload)) {
				throw new BadRequest("An OAuth settings object is required.");
			}
			const clear = payload.clear === true;
			const pair = googleAiUltraClientPair(
				payload.clientId,
				payload.clientSecret,
			);
			if (
				(!clear && !pair) ||
				(clear &&
					(payload.clientId !== undefined ||
						payload.clientSecret !== undefined))
			) {
				throw new BadRequest(
					"Supply both an approved Google OAuth client ID and its secret, or clear the override.",
				);
			}
			try {
				if (clear) {
					await store.deleteRecord(key);
				} else {
					await store.modifyRecord(key, async () => ({
						kind: "grant",
						payload: pair,
					}));
				}
			} catch {
				// A credential-provider error may contain values not safe to return over RPC.
				throw new Error("Google OAuth settings could not be saved.");
			}
		},
	};
	return { credentials: startup.pair, controller };
}

export function googleOAuthSettingsAllowed(
	providers: readonly string[] | undefined,
): boolean {
	return (
		providers?.includes("google-ai-ultra") === true &&
		process.env.GOOGLE_AI_ULTRA_APPROVED_CLIENT === "1"
	);
}

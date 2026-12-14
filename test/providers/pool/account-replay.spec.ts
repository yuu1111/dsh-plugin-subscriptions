import assert from "node:assert/strict";
import { test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import type {
	GenerateOptions,
	Message,
	StreamChunk,
} from "@deepseek-ai/dsh-llm";
import { LlmAdapter, LlmRuntime, MessageId } from "@deepseek-ai/dsh-llm";
import { accountModelId } from "../../../src/core/account-model-id.js";
import { AccountPreferencesAdapter } from "../../../src/providers/pool/account-preferences.js";
import { PoolAdapter } from "../../../src/providers/pool/adapter.js";
import { poolKey } from "../../../src/providers/pool/family.js";
import { PoolHealthRegistry } from "../../../src/providers/pool/health.js";
import { PoolUsageTracker } from "../../../src/providers/pool/usage.js";
import { ProviderSettingsStore } from "../../../src/settings/provider-settings.js";
import { streamAntigravity } from "../../../src/translate/antigravity/stream.js";
import { toAntigravityRequest } from "../../../src/translate/antigravity/translate.js";
import { resolveImages } from "../../../src/translate/resolved.js";
import { accountHome } from "../../support/accounts.js";
import { noop } from "../../support/noop.js";

for (const mode of ["independent", "pool"] as const) {
	void test(`${mode} routes retain signed replay only for the originating account and model`, async (t) => {
		accountHome();
		const model = "gemini-3-test";
		let wire: ReturnType<typeof toAntigravityRequest>["request"]["contents"] =
			[];

		class Raw extends LlmAdapter {
			listOwnModels = async (provider: string) => [
				{ provider, id: model, name: model },
			];
			resolveOwnModel = async (provider: string, id: string) => ({
				provider,
				id,
				name: id,
			});

			clearAccountCatalog = noop;

			stream(): AsyncIterable<StreamChunk> {
				return {
					[Symbol.asyncIterator]: () => ({
						next: () => Promise.reject(new Error("use account seam")),
					}),
				};
			}

			async *streamAccount(
				options: GenerateOptions,
				account: string,
			): AsyncIterable<StreamChunk> {
				wire = toAntigravityRequest(
					options,
					await resolveImages(options.messages, undefined, t.signal),
					"project",
					options.model,
					undefined,
				).request.contents;
				const frame = {
					response: {
						candidates: [
							{
								content: {
									parts: [
										{
											thought: true,
											text: "signed reasoning",
											thoughtSignature: `signature-${account}`,
										},
										{ text: "OK" },
									],
								},
								finishReason: "STOP",
							},
						],
					},
				};
				yield* streamAntigravity(
					new Blob([`data: ${JSON.stringify(frame)}\n\n`]).stream(),
					noop,
					undefined,
					t.signal,
				);
			}
		}

		const raw = new Raw();
		const settings = new ProviderSettingsStore();
		await settings.set("antigravity", {
			accounts: {
				a: { independentEntry: true },
				b: { independentEntry: true },
			},
		});
		let member = "a";
		const pool = new PoolAdapter({
			onRequestEnd: noop,
			adapters: { antigravity: raw },
			health: new PoolHealthRegistry(),
			usage: new PoolUsageTracker(() => undefined),
			strategy: "priority",
			switchMargin: 2,
			defaultAccount: async () => "a",
			resolveAccount: async (_provider, account) => account,
			families: async () =>
				new Map([
					[
						poolKey("antigravity", "tier"),
						{ members: [{ provider: "antigravity", account: member, model }] },
					],
				]),
			tiers: {},
			onWarn: noop,
		});
		const route = new AccountPreferencesAdapter({
			onRequestEnd: noop,
			enabled: () => true,
			provider: "antigravity",
			adapter: raw,
			settings,
			accounts: async () => ["a", "b"].map((key) => ({ key, label: key })),
			pool: () => (mode === "pool" ? pool : undefined),
		});
		const llm = new LlmRuntime(new Context());
		const dispose = llm.registerAdapter(["antigravity"], route);
		const selected = mode === "pool" ? "tier" : accountModelId("a", model);
		const history: Message[] = [];
		try {
			const content: Message["content"][number][] = [];
			let replayState: Extract<StreamChunk, { type: "finish" }>["replayState"];
			for await (const chunk of llm.stream({
				provider: "antigravity",
				model: selected,
				messages: [],
			})) {
				if (chunk.type === "block-end") {
					content.push(chunk.block);
				}
				if (chunk.type === "finish") {
					replayState = chunk.replayState;
				}
			}
			assert.ok(replayState);
			history.push({
				role: "assistant",
				id: MessageId("signed"),
				source: {
					kind: "model",
					provider: "antigravity",
					model: selected,
					replayState,
				},
				content,
			});
			const saved = structuredClone(history);
			for await (const _ of llm.stream({
				provider: "antigravity",
				model: selected,
				messages: history,
			})) {
				/* drain */
			}
			assert.ok(
				wire.some((message) =>
					message.parts.some((part) => part.thoughtSignature === "signature-a"),
				),
				"same route must preserve signed thinking",
			);
			member = "b";
			pool.invalidate();
			const next = mode === "pool" ? "tier" : accountModelId("b", model);
			for await (const _ of llm.stream({
				provider: "antigravity",
				model: next,
				messages: history,
			})) {
				/* drain */
			}
			assert.equal(
				wire.some((message) =>
					message.parts.some((part) => part.thoughtSignature === "signature-a"),
				),
				false,
				"different account must not inherit private replay",
			);
			assert.deepEqual(history, saved, "durable history stays unchanged");
		} finally {
			dispose();
		}
	});
}

import type { GlmSession } from "../auth/session-types.js";
import { proxiedFetch } from "../core/http.js";

function rootOf(station: GlmSession["station"]): string {
	return station === "zai" ? "https://api.z.ai" : "https://open.bigmodel.cn";
}

export async function fetchGlmModels(
	session: GlmSession,
	fetchFn: typeof fetch = proxiedFetch,
	signal?: AbortSignal,
): Promise<string[]> {
	const response = await fetchFn(
		`${rootOf(session.station)}/api/paas/v4/models`,
		{
			redirect: "error",
			headers: {
				authorization: `Bearer ${session.accessToken}`,
				accept: "application/json",
			},
			...(signal === undefined ? {} : { signal }),
		},
	);
	if (!response.ok) {
		throw new Error(
			`GLM model discovery failed (HTTP ${String(response.status)})`,
		);
	}
	const body = (await response.json()) as { data?: unknown };
	const rows = Array.isArray(body.data) ? body.data : [];
	const ids: string[] = [];
	const seen = new Set<string>();
	for (const row of rows) {
		if (typeof row !== "object" || row === null) {
			continue;
		}
		const id = (row as { id?: unknown }).id;
		if (typeof id !== "string" || id.length === 0 || seen.has(id)) {
			continue;
		}
		if (!/^glm-5(?:[.-]|$)/i.test(id) || /-legal$/i.test(id)) {
			continue;
		}
		seen.add(id);
		ids.push(id);
	}
	if (ids.length === 0) {
		throw new Error("GLM model discovery returned no coding-plan models");
	}
	return ids;
}

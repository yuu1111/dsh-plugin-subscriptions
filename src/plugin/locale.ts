import type { Context } from "@deepseek-ai/cordis";
export function hostLocale(ctx: Context) {
	try {
		const settings = ctx.get("settings") as
			| {
					describe(options: {
						redactSecrets: boolean;
					}): Array<{ ns: string; value?: { preference?: unknown } }>;
			  }
			| undefined;
		const preference = settings
			?.describe({ redactSecrets: true })
			.find((item) => item.ns === "locale")?.value?.preference;
		if (typeof preference === "string" && preference.trim()) {
			return preference.trim();
		}
	} catch {
		return Intl.DateTimeFormat().resolvedOptions().locale;
	}
	return Intl.DateTimeFormat().resolvedOptions().locale;
}

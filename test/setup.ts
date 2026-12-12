import { readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transformSync } from "esbuild";

const require = createRequire(import.meta.url);
const primitives = pathToFileURL(
	require
		.resolve("@deepseek-ai/dsh-client-ui-primitives/package.json")
		.replace("package.json", "src/client/index.ts"),
).href;

registerHooks({
	resolve(specifier, context, nextResolve) {
		return specifier === "@deepseek-ai/dsh-client-ui-primitives/client"
			? { url: primitives, format: "module", shortCircuit: true }
			: nextResolve(specifier, context);
	},
	load(url, context, nextLoad) {
		if (url.endsWith(".css")) {
			return {
				format: "module",
				source: "export default {}",
				shortCircuit: true,
			};
		}
		if (url.endsWith(".tsx") && url.includes("/node_modules/")) {
			const sourcefile = fileURLToPath(url);
			const { code } = transformSync(readFileSync(sourcefile, "utf8"), {
				sourcefile,
				loader: "tsx",
				jsx: "automatic",
				format: "esm",
				target: "es2022",
			});
			return { format: "module", source: code, shortCircuit: true };
		}
		return nextLoad(url, context);
	},
});

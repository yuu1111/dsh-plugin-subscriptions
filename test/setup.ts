import { readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const require = createRequire(import.meta.url);
const primitives = pathToFileURL(
	require
		.resolve("@deepseek-ai/dsh-client-ui-primitives/package.json")
		.replace("package.json", "src/client/index.ts"),
).href;

// tsx leaves node_modules out of tsconfig, so primitives' .tsx would compile with the classic JSX runtime.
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
			const { outputText } = ts.transpileModule(
				readFileSync(fileURLToPath(url), "utf8"),
				{
					compilerOptions: {
						jsx: ts.JsxEmit.ReactJSX,
						module: ts.ModuleKind.ESNext,
						target: ts.ScriptTarget.ES2022,
					},
				},
			);
			return { format: "module", source: outputText, shortCircuit: true };
		}
		return nextLoad(url, context);
	},
});

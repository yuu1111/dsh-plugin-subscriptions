import { library } from "@yuu1111/knip-config/library"

export default {
	...library,
	entry: ["src/index.ts", "src/client/index.ts", "tsdown.config.ts", "tsdown.prepare.config.ts", "scripts/**/*.mjs", "test/**/*.{ts,tsx,mjs}"]
}

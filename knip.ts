import { application } from "@yuu1111/knip-config/application"

export default {
	...application,
	entry: ["scripts/**/*.mjs", "test/**/*.{ts,tsx,mjs}"]
}

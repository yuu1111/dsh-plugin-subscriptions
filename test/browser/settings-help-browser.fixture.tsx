import { createRoot } from "react-dom/client";
import { UsageBadgeDisplaySetting } from "../../src/client/components/badge/UsageBadgeDisplaySetting.js";
import { en } from "../../src/client/i18n/en.js";
import { zh } from "../../src/client/i18n/zh.js";
import { defined } from "../../src/core/defined.js";

const dictionary = location.search.includes("locale=zh") ? zh : en;
createRoot(
	defined(
		document.getElementById("root"),
		"document.getElementById('root') is missing",
	),
).render(
	<>
		<button type="button">Before settings</button>
		<UsageBadgeDisplaySetting
			t={(key, params) =>
				Object.entries(params ?? {}).reduce(
					(text, [name, value]) => text.replaceAll(`{${name}}`, String(value)),
					dictionary[key],
				)
			}
		/>
		<button type="button">Outside settings</button>
	</>,
);

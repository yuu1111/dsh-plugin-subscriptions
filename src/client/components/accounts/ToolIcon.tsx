import type { SubscriptionTool } from "../../../settings/provider-settings.js";

/**
 * ツールごとの図形を返す
 *
 * @param tool - 対象のツール
 * @returns SVG の中身
 */
function toolGlyph(tool: SubscriptionTool) {
	if (tool === "image_generate") {
		return (
			<>
				<rect x="3" y="4" width="18" height="16" rx="2" />
				<circle cx="8" cy="9" r="1.5" />
				<path d="m4 18 5-5 3 3 3-4 5 6" />
			</>
		);
	}
	if (tool === "video_generate") {
		return (
			<>
				<rect x="3" y="5" width="13" height="14" rx="2" />
				<path d="m16 10 5-3v10l-5-3z" />
			</>
		);
	}
	if (tool === "web_search") {
		return (
			<>
				<circle cx="12" cy="12" r="9" />
				<path d="M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18" />
			</>
		);
	}
	return (
		<>
			<path d="M5 4 19 20M19 4 5 20" />
			<circle cx="18" cy="18" r="3" />
			<path d="m20.2 20.2 1.8 1.8" />
		</>
	);
}

/**
 * Decorative symbols complement the existing translated labels.
 */
export function ToolIcon({ tool }: { tool: SubscriptionTool }) {
	return (
		<svg
			aria-hidden="true"
			width="16"
			height="16"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.7"
			strokeLinecap="round"
			strokeLinejoin="round"
			style={{ flex: "0 0 auto", marginTop: 2 }}
		>
			{toolGlyph(tool)}
		</svg>
	);
}

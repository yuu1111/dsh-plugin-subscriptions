import type {} from "@deepseek-ai/dsh-client-ui-session/client";
import type {
	PropsLocale,
	PropsRuntime,
} from "@deepseek-ai/dsh-client-ui-slots";
import type {
	ModelSelection,
	SubscriptionUsageBadgeInjected,
} from "../../lib/badge/usage-badge-types.js";
import { SubscriptionUsageBadge } from "./SubscriptionUsageBadge.js";

interface ChatNode {
	kind: string;
	anchorSeq: number;
	data: unknown;
}

function readChatView(views: object): unknown {
	if (!("get" in views) || typeof views.get !== "function") {
		return undefined;
	}
	const chat: unknown = views.get("chat");
	return chat;
}

function modelFromLatestTurn(chat: unknown): ModelSelection | undefined {
	if (typeof chat !== "object" || chat === null || !("nodes" in chat)) {
		return;
	}
	const nodes = chat.nodes as { values?: () => Iterable<ChatNode> } | undefined;
	if (typeof nodes?.values !== "function") {
		return;
	}
	let latest: ChatNode | undefined;
	for (const node of nodes.values()) {
		if (
			node.kind === "turn-tail" &&
			(latest === undefined || node.anchorSeq > latest.anchorSeq)
		) {
			latest = node;
		}
	}
	const data = latest?.data;
	if (typeof data !== "object" || data === null || !("tokenUsage" in data)) {
		return;
	}
	const usage = data.tokenUsage;
	if (
		typeof usage !== "object" ||
		usage === null ||
		!("routes" in usage) ||
		!Array.isArray(usage.routes)
	) {
		return;
	}
	const route: unknown = usage.routes.at(-1);
	if (
		typeof route !== "object" ||
		route === null ||
		!("provider" in route) ||
		!("model" in route) ||
		typeof route.provider !== "string" ||
		!route.provider ||
		typeof route.model !== "string" ||
		!route.model
	) {
		return;
	}
	return { provider: route.provider, model: route.model };
}

export type SubagentSubscriptionUsageBadgeProps = Pick<
	PropsRuntime<"conversation.session.header.utilities">,
	"sessionId" | "useSession" | "useSessions" | "useConversation"
> &
	Partial<Pick<SubscriptionUsageBadgeInjected, "rpc">> &
	Partial<PropsLocale<"settings.subscriptions">>;

export function SubagentSubscriptionUsageBadge(
	props: SubagentSubscriptionUsageBadgeProps,
) {
	const { sessionId, useSession, useSessions } = props;
	const addressedChild = useSession(
		(session) => session.subagent !== undefined && session.subagent !== null,
	);
	const listedChild = useSessions(
		(sessions) => sessions.byId[sessionId]?.origin === "subagent",
	);
	return addressedChild || listedChild ? <SubagentUsage {...props} /> : null;
}

function SubagentUsage({
	useConversation,
	rpc,
	t,
}: SubagentSubscriptionUsageBadgeProps) {
	const selectedModel = useConversation(
		({ views }) => modelFromLatestTurn(readChatView(views)),
		(left, right) =>
			left?.provider === right?.provider && left?.model === right?.model,
	);
	return (
		<SubscriptionUsageBadge
			header
			selectedModel={selectedModel}
			{...(rpc === undefined ? {} : { rpc })}
			{...(t === undefined ? {} : { t })}
		/>
	);
}

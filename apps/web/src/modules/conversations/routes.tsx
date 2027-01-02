import { createRoute, lazyRouteComponent, type AnyRoute } from "@tanstack/react-router";
import { OUTCOMES } from "@crew/shared/outcomes";
import { oneOfParam, pageParam, uuidParam, type SearchParams } from "@/lib/search-params";
import { appRoute } from "@/routes/app";

type ConversationSearch = {
  agentId?: string;
  outcome?: (typeof OUTCOMES)[number];
  feedback?: "helpful" | "not_helpful";
  page?: number;
  exchange?: string;
};

const conversationSearch = (search: SearchParams): ConversationSearch => ({
  agentId: uuidParam(search.agentId),
  outcome: oneOfParam(OUTCOMES, search.outcome),
  feedback: oneOfParam(["helpful", "not_helpful"], search.feedback),
  page: pageParam(search.page),
  exchange: uuidParam(search.exchange),
});

export const conversationsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/conversations",
  validateSearch: conversationSearch,
  component: lazyRouteComponent(() => import("./conversations-route"), "ConversationsRoute"),
});

export const routes: AnyRoute[] = [conversationsRoute];

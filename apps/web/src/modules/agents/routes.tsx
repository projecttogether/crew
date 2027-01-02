import { createRoute, lazyRouteComponent, type AnyRoute } from "@tanstack/react-router";
import { oneOfParam, type SearchParams } from "@/lib/search-params";
import { appRoute } from "@/routes/app";

const tabSearch = (search: SearchParams): { tab?: "settings" | "test" } => ({
  tab: oneOfParam(["settings", "test"], search.tab),
});

const agentsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/agents",
  component: lazyRouteComponent(() => import("./agents-page"), "AgentsPage"),
});

export const newAgentRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/agents/new",
  validateSearch: tabSearch,
  component: lazyRouteComponent(() => import("./agent-routes"), "NewAgentRoute"),
});

export const agentRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/agents/$agentId",
  validateSearch: tabSearch,
  component: lazyRouteComponent(() => import("./agent-routes"), "AgentRoute"),
});

export const routes: AnyRoute[] = [agentsRoute, newAgentRoute, agentRoute];

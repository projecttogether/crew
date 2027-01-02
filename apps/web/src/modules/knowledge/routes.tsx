import { createRoute, lazyRouteComponent, type AnyRoute } from "@tanstack/react-router";
import { appRoute, requireAdmin } from "@/routes/app";

const knowledgeRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/knowledge",
  beforeLoad: requireAdmin,
  component: lazyRouteComponent(() => import("./knowledge-page"), "KnowledgePage"),
});

const newSourceRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/knowledge/new",
  beforeLoad: requireAdmin,
  component: lazyRouteComponent(() => import("./source-routes"), "NewSourceRoute"),
});

export const sourceRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/knowledge/$sourceId",
  beforeLoad: requireAdmin,
  component: lazyRouteComponent(() => import("./source-routes"), "SourceRoute"),
});

export const routes: AnyRoute[] = [knowledgeRoute, newSourceRoute, sourceRoute];

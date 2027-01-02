import { createRoute, lazyRouteComponent, type AnyRoute } from "@tanstack/react-router";
import { pageParam, type SearchParams } from "@/lib/search-params";
import { appRoute, requireAdmin } from "@/routes/app";

export const auditRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/audit",
  beforeLoad: requireAdmin,
  validateSearch: (search: SearchParams): { page?: number } => ({ page: pageParam(search.page) }),
  component: lazyRouteComponent(() => import("./audit-route"), "AuditRoute"),
});

export const routes: AnyRoute[] = [auditRoute];

import { createRoute, lazyRouteComponent, type AnyRoute } from "@tanstack/react-router";
import { appRoute, requireAdmin } from "@/routes/app";

const providersRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/providers",
  beforeLoad: requireAdmin,
  component: lazyRouteComponent(() => import("./providers-page"), "ProvidersPage"),
});

export const routes: AnyRoute[] = [providersRoute];

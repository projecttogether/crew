import { createRoute, lazyRouteComponent, type AnyRoute } from "@tanstack/react-router";
import { appRoute, requireAdmin } from "@/routes/app";

const usersRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/users",
  beforeLoad: requireAdmin,
  component: lazyRouteComponent(() => import("./users-page"), "UsersPage"),
});

export const routes: AnyRoute[] = [usersRoute];

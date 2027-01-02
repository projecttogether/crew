import { createRoute, lazyRouteComponent, type AnyRoute } from "@tanstack/react-router";
import { appRoute, requireAdmin } from "@/routes/app";

const settingsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/settings",
  beforeLoad: requireAdmin,
  component: lazyRouteComponent(() => import("./settings-page"), "SettingsPage"),
});

export const routes: AnyRoute[] = [settingsRoute];

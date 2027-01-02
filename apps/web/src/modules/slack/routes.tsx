import { createRoute, lazyRouteComponent, type AnyRoute } from "@tanstack/react-router";
import { appRoute, requireAdmin } from "@/routes/app";

const slackRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/slack",
  beforeLoad: requireAdmin,
  component: lazyRouteComponent(() => import("./slack-page"), "SlackPage"),
});

export const routes: AnyRoute[] = [slackRoute];

import { createRoute, lazyRouteComponent, type AnyRoute } from "@tanstack/react-router";
import { appRoute, requireAdmin } from "@/routes/app";

const githubRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/github",
  beforeLoad: requireAdmin,
  component: lazyRouteComponent(() => import("./github-page"), "GithubPage"),
});

export const routes: AnyRoute[] = [githubRoute];

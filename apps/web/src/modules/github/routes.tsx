import { createRoute, type AnyRoute } from "@tanstack/react-router";
import { appRoute, requireAdmin } from "@/routes/app";
import { GithubPage } from "./github-page";

const githubRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/github",
  beforeLoad: requireAdmin,
  component: GithubPage,
});

export const routes: AnyRoute[] = [githubRoute];

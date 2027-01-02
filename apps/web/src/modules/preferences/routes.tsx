import { createRoute, lazyRouteComponent, type AnyRoute } from "@tanstack/react-router";
import { PREFERENCES_PATH } from "@/app/navigation";
import { appRoute } from "@/routes/app";

const preferencesRoute = createRoute({
  getParentRoute: () => appRoute,
  path: PREFERENCES_PATH,
  component: lazyRouteComponent(() => import("./preferences-page"), "PreferencesPage"),
});

export const routes: AnyRoute[] = [preferencesRoute];

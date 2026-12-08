import agents from "./agents";
import exchanges from "./exchanges";
import github from "./github";
import knowledge from "./knowledge";
import meta from "./meta";
import providers from "./providers";
import settings from "./settings";
import slack from "./slack";
import testRuns from "./test-runs";
import users from "./users";

/** Routers mounted under /api/v1. */
export const API_MODULES = [
  meta,
  agents,
  testRuns,
  providers,
  knowledge,
  slack,
  github,
  exchanges,
  settings,
  users,
];

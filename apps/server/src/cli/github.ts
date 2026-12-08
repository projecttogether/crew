import { githubSettingsUpdateSchema } from "@crew/shared/api/github";
import { getStoredGithub } from "../core/settings";
import { getDb } from "../db/client";
import { parseJsonBody } from "../http/json";
import { checkGithub, readGithub, saveGithub } from "../modules/github";
import type { SingleSetting } from "./settings";

/** `github`: Admin › GitHub (/api/v1/github). The private key goes in the body on stdin. */
export const github: SingleSetting = {
  kind: "single",
  name: "github",
  label: "GitHub: the GitHub App Product Owner agents read repositories with",
  async status() {
    const stored = await getStoredGithub(getDb());
    if (!stored.appId && !stored.privateKeyEncrypted)
      return { state: "not set", hints: ["public repositories only, anonymously"] };
    const hints = [
      stored.appId ? `App ID ${stored.appId}` : "no App ID",
      stored.privateKeyEncrypted ? `key ${stored.privateKeyFingerprint ?? "stored"}` : "no private key",
    ];
    return { state: stored.appId && stored.privateKeyEncrypted ? "set" : "incomplete", hints };
  },
  show: () => readGithub(),
  apply: (actor, body) => saveGithub(actor, parseJsonBody(body, githubSettingsUpdateSchema)),
  test: () => checkGithub(),
};

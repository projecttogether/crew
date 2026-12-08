import { describe, expect, it } from "vitest";
import { slackManifest } from "./manifest";

describe("slackManifest", () => {
  it("turns on Socket Mode and interactivity for the buttons of issue drafts, without a request URL", () => {
    const manifest = slackManifest("Example Crew") as {
      settings: { interactivity: Record<string, unknown>; socket_mode_enabled: boolean };
      features: { bot_user: { display_name: string } };
    };
    expect(manifest.settings.socket_mode_enabled).toBe(true);
    expect(manifest.settings.interactivity).toEqual({ is_enabled: true });
    expect(manifest.features.bot_user.display_name).toBe("Example Crew");
  });
});

import { afterEach, describe, expect, it } from "vitest";
import { moveLegacyPreferences } from "./legacy-preferences";

describe("moveLegacyPreferences", () => {
  afterEach(() => localStorage.clear());

  it("keeps the choices stored under the old names", () => {
    localStorage.setItem("support-agent.locale", "de");
    localStorage.setItem("support-agent.theme", "dark");
    localStorage.setItem("support-agent.shortcuts", "off");
    moveLegacyPreferences();
    expect(localStorage.getItem("crew.locale")).toBe("de");
    expect(localStorage.getItem("crew.theme")).toBe("dark");
    expect(localStorage.getItem("crew.shortcuts")).toBe("off");
    expect(localStorage.getItem("support-agent.locale")).toBeNull();
  });

  it("never overwrites a choice made under the new name", () => {
    localStorage.setItem("support-agent.theme", "dark");
    localStorage.setItem("crew.theme", "light");
    moveLegacyPreferences();
    expect(localStorage.getItem("crew.theme")).toBe("light");
    expect(localStorage.getItem("support-agent.theme")).toBeNull();
  });
});

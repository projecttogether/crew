import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { setHideData, startHideData } from "@/lib/hide-data";
import { renderWithProviders } from "@/test-utils";
import { HideDataButton } from "./hide-data-button";

const hiding = () => document.documentElement.hasAttribute("data-hide-data");

describe("Hide data", () => {
  afterEach(() => {
    act(() => setHideData(false));
    localStorage.clear();
  });

  it("blurs from the first render when it was on before", () => {
    localStorage.setItem("crew.hideData", "on");
    startHideData();
    expect(hiding()).toBe(true);
  });

  it("switches on and off with the button and keeps the choice", () => {
    renderWithProviders(
      <TooltipProvider>
        <HideDataButton />
      </TooltipProvider>,
    );
    const button = screen.getByRole("button", { name: "Hide data" });
    expect(button).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-pressed", "true");
    expect(hiding()).toBe(true);
    expect(localStorage.getItem("crew.hideData")).toBe("on");

    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-pressed", "false");
    expect(hiding()).toBe(false);
    expect(localStorage.getItem("crew.hideData")).toBeNull();
  });

  it("follows a change in another tab", () => {
    startHideData();
    localStorage.setItem("crew.hideData", "on");
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: "crew.hideData", newValue: "on" }));
    });
    expect(hiding()).toBe(true);
  });
});

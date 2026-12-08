import { useSyncExternalStore } from "react";

/**
 * "Hide data": blurs who people are and what they wrote, so that the app can
 * be shown to someone outside the organization. Elements with a
 * `data-sensitive` attribute are blurred while <html> has `data-hide-data`
 * (styles.css). The choice stays in this browser and applies to its other
 * tabs at once. It changes only what the screen shows: the data still loads.
 */
const STORAGE_KEY = "crew.hideData";
const ATTRIBUTE = "data-hide-data";

let hidden = false;
const listeners = new Set<() => void>();

function stored(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === "on";
  } catch {
    return false;
  }
}

function apply(next: boolean) {
  hidden = next;
  document.documentElement.toggleAttribute(ATTRIBUTE, next);
  for (const listener of listeners) listener();
}

/** Applies the stored choice before the first render, so that nothing shows unblurred. */
export function startHideData() {
  apply(stored());
  window.addEventListener("storage", (event) => {
    if (event.key === STORAGE_KEY || event.key === null) apply(stored());
  });
}

export function setHideData(next: boolean) {
  apply(next);
  try {
    if (next) localStorage.setItem(STORAGE_KEY, "on");
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Private mode: the choice still applies to this page.
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useHideData(): boolean {
  return useSyncExternalStore(subscribe, () => hidden);
}

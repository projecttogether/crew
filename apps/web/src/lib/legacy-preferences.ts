/** Crew was called Support Agent: moves the choices people stored under its names. */
const PREFERENCES = ["locale", "theme", "shortcuts"] as const;

export function moveLegacyPreferences(storage: Storage = window.localStorage): void {
  try {
    for (const name of PREFERENCES) {
      const legacy = `support-agent.${name}`;
      const value = storage.getItem(legacy);
      if (value === null) continue;
      if (storage.getItem(`crew.${name}`) === null) storage.setItem(`crew.${name}`, value);
      storage.removeItem(legacy);
    }
  } catch {
    // Storage blocked (private mode): there is nothing to move.
  }
}

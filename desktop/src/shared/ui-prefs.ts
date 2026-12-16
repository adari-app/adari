// Interface scale (90%, 100%, 110%, 120%) and subtle surface contrast presets,
// persisted in desktop renderer preferences. Pure data in, pure data out.

export const uiPrefsStorageKey = "adari.ui.prefs";

export type UiScale = 90 | 100 | 110 | 120;
export type SurfaceContrast = "standard" | "elevated" | "high";

export const uiScaleOptions: readonly UiScale[] = [90, 100, 110, 120];
export const surfaceContrastOptions: readonly { readonly id: SurfaceContrast; readonly label: string }[] = [
  { id: "standard", label: "Standard" },
  { id: "elevated", label: "Elevated" },
  { id: "high", label: "High" },
];

export interface UiPrefs {
  readonly scale: UiScale;
  readonly contrast: SurfaceContrast;
}

export const defaultUiPrefs: UiPrefs = {
  scale: 100,
  contrast: "standard",
};

export function isUiScale(value: unknown): value is UiScale {
  return value === 90 || value === 100 || value === 110 || value === 120;
}

export function isSurfaceContrast(value: unknown): value is SurfaceContrast {
  return value === "standard" || value === "elevated" || value === "high";
}

export function decodeUiPrefs(raw: unknown): UiPrefs {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return defaultUiPrefs;
  const obj = raw as Record<string, unknown>;
  const scale: UiScale = isUiScale(obj["scale"]) ? obj["scale"] : 100;
  const contrast: SurfaceContrast = isSurfaceContrast(obj["contrast"]) ? obj["contrast"] : "standard";
  return { scale, contrast };
}

export function loadUiPrefs(storage: Pick<Storage, "getItem"> | null): UiPrefs {
  try {
    const raw = storage?.getItem(uiPrefsStorageKey);
    if (raw === null || raw === undefined) return defaultUiPrefs;
    return decodeUiPrefs(JSON.parse(raw));
  } catch {
    return defaultUiPrefs;
  }
}

export function saveUiPrefs(storage: Pick<Storage, "setItem"> | null, prefs: UiPrefs): void {
  try {
    storage?.setItem(uiPrefsStorageKey, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota or sandbox errors.
  }
}

export interface RootStyleTarget {
  readonly style: {
    fontSize: string;
    setProperty(name: string, value: string): void;
  };
  readonly dataset: Record<string, string | undefined>;
}

/** Applies rem-based scale and surface contrast tokens to the document root element. */
export function applyUiPrefsToRoot(root: RootStyleTarget | null | undefined, prefs: UiPrefs): void {
  if (root === null || root === undefined || root.style === undefined || typeof root.style.setProperty !== "function" || root.dataset === undefined) {
    return;
  }
  root.style.fontSize = `${prefs.scale}%`;
  root.style.setProperty("--ui-scale", String(prefs.scale / 100));
  root.dataset["uiScale"] = String(prefs.scale);
  root.dataset["contrast"] = prefs.contrast;
}

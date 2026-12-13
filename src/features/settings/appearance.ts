export type Tone = "light" | "dark";
export interface Adjustments {
  accent: string;
  background: string;
  foreground: string;
  radius: number;
  opacity: number;
  blur: number;
}
export interface Theme extends Adjustments {
  border?: string;
  surface?: string;
  field?: string;
  focus?: string;
}
export interface ThemeChoice {
  id: string;
  name: string;
  theme: Theme;
}
export interface Appearance {
  active: string;
  changes: Partial<Adjustments>;
  saved: ThemeChoice[];
}
export const defaultAppearance: Appearance = { active: "default", changes: {}, saved: [] };
export const builtinNames = {
  default: "默认",
  st: "跟随 ST",
  snow: "雪境",
  ink: "墨夜",
  paper: "暖纸",
  mist: "柔雾",
};
export const adjustmentLimits = { radius: [0, 24], opacity: [60, 100], blur: [0, 24] } as const;
export function isColor(value: unknown): value is string {
  return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);
}
function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}
function adjustments(raw: unknown) {
  const values = object(raw);
  const result: Partial<Adjustments> = {};
  for (const key of ["accent", "background", "foreground"] as const) {
    const color = values[key];
    if (isColor(color)) {
      result[key] = color;
    }
  }
  for (const key of ["radius", "opacity", "blur"] as const) {
    const v = values[key],
      [min, max] = adjustmentLimits[key];
    if (typeof v === "number" && Number.isInteger(v) && v >= min && v <= max) {
      result[key] = v;
    }
  }
  return result;
}
// Persist only resolved, bounded color/number values. Never store stylesheets or CSS expressions.
function parseTheme(raw: unknown): Theme | null {
  const data = object(raw);
  const { accent, background, foreground, radius, opacity, blur } = adjustments(data);
  if (
    !background ||
    !foreground ||
    !accent ||
    radius === undefined ||
    !opacity ||
    blur === undefined
  ) {
    return null;
  }
  const theme: Theme = {
    background,
    foreground,
    accent,
    radius,
    opacity,
    blur,
  };
  for (const key of ["border", "surface", "field", "focus"] as const) {
    const color = data[key];
    if (typeof color === "string" && /^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(color)) {
      theme[key] = color;
    }
  }
  return theme;
}
export function parseAppearance(raw: unknown): Appearance {
  const data = object(raw);
  const saved: ThemeChoice[] = [];
  const ids = new Set(Object.keys(builtinNames));
  if (Array.isArray(data.saved)) {
    for (const item of data.saved) {
      const { id, name, theme } = object(item);
      const value = parseTheme(theme);
      if (
        !value ||
        typeof id !== "string" ||
        !id ||
        ids.has(id) ||
        typeof name !== "string" ||
        !name.trim()
      ) {
        continue;
      }
      ids.add(id);
      saved.push({ id, name: name.trim(), theme: value });
    }
  }
  const valid = typeof data.active === "string" && ids.has(data.active);
  return {
    active: valid ? (data.active as string) : "default",
    changes: valid ? adjustments(data.changes) : {},
    saved,
  };
}

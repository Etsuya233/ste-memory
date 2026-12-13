import type { CSSProperties } from "react";
import {
  builtinNames,
  type Theme,
  type ThemeChoice,
  type Tone,
  type Appearance,
} from "../../features/settings/appearance.ts";

export const defaults: Record<Tone, Theme> = {
  light: {
    background: "#ffffff",
    foreground: "#09090b",
    accent: "#18181b",
    radius: 22,
    opacity: 100,
    blur: 0,
  },
  dark: {
    background: "#09090b",
    foreground: "#fafafa",
    accent: "#e4e4e7",
    radius: 22,
    opacity: 100,
    blur: 0,
  },
};
export function luminance(color: string) {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(color.slice(i, i + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
export function toneOf(theme: Theme): Tone {
  return luminance(theme.background) > 0.18 ? "light" : "dark";
}
export function readableText(bg: string, preferred?: string) {
  const l = luminance(bg),
    p = preferred ? luminance(preferred) : 0;
  if (preferred && (Math.max(l, p) + 0.05) / (Math.min(l, p) + 0.05) >= 4.5) {
    return preferred;
  }
  return l > 0.179 ? "#000000" : "#ffffff";
}

export function builtins(tone: Tone, st: Theme | null): ThemeChoice[] {
  const themes: Record<keyof typeof builtinNames, Theme> = {
    default: defaults[tone],
    st: st ?? defaults[tone],
    snow: {
      background: "#1a1f28",
      foreground: "#e0e7ef",
      accent: "#c5eaff",
      border: "#c3dcf521",
      surface: "#b4cfeb11",
      field: "#080d163d",
      focus: "#a4daff7a",
      radius: 9,
      opacity: 78,
      blur: 12,
    },
    ink: {
      background: "#141718",
      foreground: "#ecf1ef",
      accent: "#a9d6c8",
      radius: 5,
      opacity: 100,
      blur: 0,
    },
    paper: {
      background: "#f8f2e7",
      foreground: "#392c23",
      accent: "#935022",
      radius: 10,
      opacity: 100,
      blur: 0,
    },
    mist: {
      background: "#f2f2fb",
      foreground: "#292638",
      accent: "#6954a2",
      radius: 18,
      opacity: 86,
      blur: 16,
    },
  };
  return (Object.keys(themes) as (keyof typeof themes)[]).map((id) => ({
    id,
    name: builtinNames[id],
    theme: themes[id],
  }));
}

export function currentTheme(state: Appearance, choices: ThemeChoice[], override?: Tone) {
  const base = choices.find((c) => c.id === state.active) ?? choices[0]!;
  const theme = { ...base.theme, ...state.changes };
  if (!override || override === toneOf(theme)) {
    return theme;
  }
  const alt = defaults[override];
  return {
    ...alt,
    accent: base.id === "default" && !state.changes.accent ? alt.accent : theme.accent,
    radius: theme.radius,
    blur: theme.blur,
    opacity: theme.opacity,
  };
}

export function themeVariables(t: Theme): CSSProperties {
  const dark = toneOf(t) === "dark";
  const base = defaults[dark ? "dark" : "light"];
  const { background: bg, foreground: fg, accent, radius } = t;
  const panel = "color-mix(in srgb, " + bg + " " + t.opacity + "%, transparent)";
  const subtle = "color-mix(in srgb," + fg + " 8%, " + bg + ")";
  const mix = (percent: number) => "color-mix(in srgb," + fg + " " + percent + "%, " + bg + ")";
  const variables: Record<string, string> = {
    "--stm-panel": panel,
    "--stm-blur": t.blur + "px",
    "--stm-control-radius": radius + "px",
    "--stm-surface": t.surface ?? "transparent",
  };
  if (radius !== 22) {
    variables["--radius"] = Math.min(radius, 10) + "px";
  }
  if (accent !== base.accent || bg !== base.background) {
    variables["--primary"] = accent;
    variables["--primary-foreground"] = readableText(accent);
    variables["--ring"] = t.focus ?? accent;
  }
  if (bg !== base.background || fg !== base.foreground || t.border || t.field || t.surface) {
    Object.assign(variables, {
      "--background": bg,
      "--foreground": fg,
      "--card": mix(4),
      "--card-foreground": fg,
      "--popover": mix(4),
      "--popover-foreground": fg,
      "--secondary": subtle,
      "--secondary-foreground": fg,
      "--accent": "color-mix(in srgb, " + accent + " 14%, " + bg + ")",
      "--accent-foreground": fg,
      "--muted": subtle,
      "--muted-foreground": mix(dark ? 74 : 72),
      "--border": t.border ?? mix(17),
      "--input": mix(22),
      "--stm-field": t.field ?? mix(8),
    });
  }
  return variables as CSSProperties;
}

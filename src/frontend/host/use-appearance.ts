import { useEffect, useState } from "react";
import type { SettingsService } from "../../features/settings/settings-service.ts";
import type { Tone, Appearance } from "../../features/settings/appearance.ts";
import type { AppearanceController } from "../appearance/context.ts";
import { builtins, currentTheme, themeVariables, toneOf } from "../appearance/theme.ts";
import { readHostTheme, watchHostTheme } from "./st-appearance.ts";

export function useAppearance(service: SettingsService, previewTone?: Tone): AppearanceController {
  const [state, setState] = useState(() => service.read().appearance);
  const [host, setHost] = useState(readHostTheme);
  const [system, setSystem] = useState<Tone>(() =>
    matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
  );
  const [override, setOverride] = useState<Tone>();
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const media = matchMedia("(prefers-color-scheme: dark)");
    const update = () => setSystem(media.matches ? "dark" : "light");
    media.addEventListener("change", update);
    const stop = watchHostTheme(() => {
      const next = readHostTheme();
      setHost((old) => (JSON.stringify(old) === JSON.stringify(next) ? old : next));
    });
    return () => {
      stop();
      media.removeEventListener("change", update);
    };
  }, []);
  const choices = [...builtins(previewTone ?? system, host), ...state.saved];
  const theme = currentTheme(state, choices, override);
  const tone = toneOf(theme);
  const active = choices.find((p) => p.id === state.active) ?? choices[0]!;
  const name = Object.keys(state.changes).length ? active.name + " · 自定义" : active.name;
  function apply(next: Appearance, resetTone = false) {
    try {
      service.setAppearance(next);
      setState(next);
      if (resetTone) {
        setOverride(undefined);
      }
      setError(null);
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "外观未保存");
      return false;
    }
  }
  return {
    state,
    choices,
    theme,
    name,
    tone,
    style: themeVariables(theme),
    error,
    apply,
    reload() {
      setState(service.read().appearance);
      setOverride(undefined);
      setError(null);
    },
    hostAvailable: !!host,
    toggleTone: () => {
      const next = tone === "light" ? "dark" : "light";
      setOverride(next === toneOf(currentTheme(state, choices)) ? undefined : next);
    },
  };
}

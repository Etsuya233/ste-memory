import { createContext, type CSSProperties } from "react";
import type { Appearance, Theme, ThemeChoice, Tone } from "../../features/settings/appearance.ts";

export interface AppearanceController {
  state: Appearance;
  choices: ThemeChoice[];
  theme: Theme;
  name: string;
  tone: Tone;
  style: CSSProperties;
  error: string | null;
  hostAvailable: boolean;
  reload(): void;
  toggleTone(): void;
  apply(next: Appearance, resetTone?: boolean): boolean;
}

export const AppearanceContext = createContext<AppearanceController | null>(null);

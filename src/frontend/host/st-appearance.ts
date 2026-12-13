import type { Theme } from "../../features/settings/appearance.ts";
import { readableText } from "../appearance/theme.ts";

// Resolve the host's current colors to plain sRGB. No selectors or theme CSS are imported.
export function readHostTheme(): Theme | null {
  const style = getComputedStyle(document.body);
  const value = (key: string) => style.getPropertyValue(key).trim();
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) {
    return null;
  }
  const color = (...keys: string[]) => {
    for (const key of keys) {
      const raw = value(key);
      if (
        !raw ||
        !CSS.supports("color", raw) ||
        /var\(|currentcolor|inherit|initial|unset/i.test(raw)
      ) {
        continue;
      }
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = raw;
      ctx.fillRect(0, 0, 1, 1);
      const rgba = ctx.getImageData(0, 0, 1, 1).data;
      if (!rgba[3]) {
        continue;
      }
      return "#" + Array.from(rgba, (n) => n.toString(16).padStart(2, "0")).join("");
    }
    return undefined;
  };
  const panel = color("--SmartThemeBlurTintColor", "--SmartThemeChatTintColor");
  const text = color("--SmartThemeBodyColor");
  if (!panel && !text) {
    return null;
  }
  const background = panel?.slice(0, 7) ?? "#1a1f28";
  const foreground = readableText(background, text?.slice(0, 7));
  const blur = parseFloat(value("--SmartThemeBlurStrength"));
  const snow = !!value("--snow-accent");
  return {
    background,
    foreground,
    accent:
      color("--snow-accent", "--SmartThemeQuoteColor", "--SmartThemeUnderlineColor")?.slice(0, 7) ??
      foreground,
    border: color("--snow-line", "--SmartThemeBorderColor"),
    field: color("--snow-field"),
    surface: color("--snow-surface"),
    focus: color("--snow-focus"),
    radius: snow ? 9 : 10,
    opacity: panel ? Math.max(60, Math.round((parseInt(panel.slice(7), 16) * 100) / 255)) : 100,
    blur: document.body.classList.contains("noBlur")
      ? 0
      : snow
        ? matchMedia("(max-width: 768px)").matches
          ? 7
          : 10
        : Number.isFinite(blur)
          ? Math.max(0, Math.min(24, Math.round(blur)))
          : 8,
  };
}

export function watchHostTheme(onChange: () => void) {
  let frame = 0;
  const refresh = () => {
    if (!frame) {
      frame = requestAnimationFrame(() => {
        frame = 0;
        onChange();
      });
    }
  };
  const observer = new MutationObserver(refresh);
  for (const root of [document.documentElement, document.body]) {
    observer.observe(root, { attributes: true, attributeFilter: ["style", "class", "data-theme"] });
  }
  observer.observe(document.head, { subtree: true, childList: true, characterData: true });
  const narrow = matchMedia("(max-width: 768px)");
  narrow.addEventListener("change", refresh);
  window.addEventListener("focus", refresh);
  return () => {
    observer.disconnect();
    cancelAnimationFrame(frame);
    narrow.removeEventListener("change", refresh);
    window.removeEventListener("focus", refresh);
  };
}

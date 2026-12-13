import { describe, expect, it } from "vitest";
import { parseAppearance, defaultAppearance } from "../../features/settings/appearance.ts";
import { mergeSettings } from "../../features/settings/plugin-settings.ts";
import { currentTheme, builtins, readableText, defaults, toneOf } from "./theme.ts";

describe("Memory 外观", () => {
  it("旧配置、未知主题和失效的自定义主题使用默认外观", () => {
    expect(mergeSettings({}).appearance).toEqual(defaultAppearance);
    expect(
      parseAppearance({
        active: "lost",
        saved: [{ id: "lost", theme: {} }],
        changes: { opacity: 0 },
      }),
    ).toEqual(defaultAppearance);
  });
  it("保存的实际主题独立于后续宿主变化", () => {
    const host = { ...defaults.dark, opacity: 67, radius: 9, border: "#aaccee11" };
    const selected = { active: "st", changes: { blur: 0, radius: 0 }, saved: [] };
    const theme = currentTheme(selected, builtins("light", host));
    const saved = mergeSettings(
      JSON.parse(
        JSON.stringify({
          appearance: { active: "copy", saved: [{ id: "copy", name: "自定义", theme }] },
        }),
      ),
    ).appearance;
    const switched = builtins("light", defaults.light);
    expect(currentTheme(saved, [...switched, ...saved.saved])).toEqual({
      ...host,
      blur: 0,
      radius: 0,
    });
    expect(currentTheme(selected, switched)).toEqual({ ...defaults.light, blur: 0, radius: 0 });
  });
  it("拒绝任意 CSS、重复标识和越界参数", () => {
    const theme = {
      ...defaults.light,
      field: "url(https://example.invalid)",
      surface: "var(--secret)",
    };
    const copy = { id: "copy", name: "存档", theme };
    const parsed = parseAppearance({
      active: "snow",
      changes: { accent: "red", radius: 100, opacity: 30, blur: -1 },
      saved: [copy, copy, { ...copy, id: "snow" }],
    });
    expect(parsed.changes).toEqual({});
    expect(parsed.saved).toEqual([{ ...copy, theme: defaults.light }]);
  });
  it("跟随 ST 无可用颜色时回退，明暗切换不修改预设", () => {
    const choices = builtins("dark", null);
    const state = { ...defaultAppearance, active: "st" };
    expect(currentTheme(state, choices)).toEqual(defaults.dark);
    expect(toneOf(currentTheme(state, choices, "light"))).toBe("light");
    expect(currentTheme(state, choices)).toEqual(defaults.dark);
  });
  it("独立保存前景色与背景色，过滤无效颜色", () => {
    const changes = { background: "#f6f0e5", foreground: "#4b3026" };
    expect(mergeSettings({ appearance: { active: "st", changes } }).appearance.changes).toEqual(
      changes,
    );
    expect(
      parseAppearance({
        active: "default",
        changes: { background: "var(--text)", foreground: "#fff4", accent: "#996622" },
      }).changes,
    ).toEqual({ accent: "#996622" });
  });
  it("背景明暗变化时适配文字与表面，并保留用户明确选择的颜色", () => {
    const choices = builtins("light", null);
    const state = { ...defaultAppearance, active: "snow", changes: { background: "#fff8ef" } };
    const theme = currentTheme(state, choices);
    expect(theme.background).toBe("#fff8ef");
    expect(theme.foreground).toBe(defaults.light.foreground);
    expect(theme.field).toBeUndefined();
    const pinned = { ...state, changes: { ...state.changes, foreground: "#532917" } };
    expect(currentTheme(pinned, choices).foreground).toBe("#532917");
    expect(currentTheme(pinned, choices, "dark").background).toBe(defaults.dark.background);
    expect(currentTheme(pinned, choices, "light")).toEqual(currentTheme(pinned, choices));
  });
  it("低对比度文字自动回退，保留可读的主题文字", () => {
    expect(readableText("#fefefe", "#fafafa")).toBe("#000000");
    expect(readableText("#101010", "#202020")).toBe("#ffffff");
    expect(readableText("#1a1f28", "#e0e7ef")).toBe("#e0e7ef");
  });
});

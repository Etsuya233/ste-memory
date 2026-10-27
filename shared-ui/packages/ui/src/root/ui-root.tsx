"use client";

import * as React from "react";
import { BUILD_SCOPE_ID } from "../build-scope";

export type Appearance = "luma" | "nova" | "ios26";
export type Tone = "light" | "dark";
export interface ColorPair {
  background: string;
  foreground: string;
}
export interface ThemeOverrides {
  fontFamily?: string;
  radius?: string;
  colors?: {
    page?: ColorPair;
    surface?: ColorPair;
    primary?: ColorPair;
    focusRing?: string;
  };
}
export interface UIRootProps extends React.ComponentPropsWithRef<"div"> {
  children: React.ReactNode;
  appearance?: Appearance;
  tone?: Tone;
  themeOverrides?: Partial<Record<Tone, ThemeOverrides>>;
  reduceTransparency?: boolean;
  zIndexBase?: number;
  portalContainer?: HTMLElement;
}

interface UIScope {
  rootElement: HTMLDivElement | null;
  portalContainer?: HTMLElement;
  attributes: {
    "data-ste-ui": typeof BUILD_SCOPE_ID;
    "data-appearance": Appearance;
    "data-tone": Tone;
    "data-reduce-transparency": boolean;
  };
  themeStyle: React.CSSProperties;
}
const UIContext = React.createContext<UIScope | null>(null);

export function UIRoot({
  appearance = "luma",
  tone = "light",
  themeOverrides,
  reduceTransparency = false,
  zIndexBase = 1000,
  portalContainer,
  children,
  style,
  ref,
  ...props
}: UIRootProps) {
  const parent = React.useContext(UIContext);
  const [rootElement, setRootElement] = React.useState<HTMLDivElement | null>(null);
  if (parent) throw new Error("UIRoot cannot be nested inside another UIRoot.");
  if (!Number.isFinite(zIndexBase)) throw new Error("UIRoot zIndexBase must be finite.");
  if (portalContainer && !portalContainer.isConnected) {
    throw new Error("UIRoot portalContainer must be connected to its document.");
  }
  if (
    rootElement &&
    portalContainer &&
    portalContainer.ownerDocument !== rootElement.ownerDocument
  ) {
    throw new Error("UIRoot portalContainer must belong to the root's document.");
  }

  const setRootRef = React.useCallback(
    (element: HTMLDivElement | null) => {
      if (element?.parentElement?.closest("[data-ste-ui]")) {
        throw new Error("UIRoot cannot be nested inside another UI scope.");
      }
      setRootElement(element);
      if (typeof ref === "function") return ref(element);
      if (ref) ref.current = element;
    },
    [ref],
  );

  const scope = React.useMemo<UIScope>(() => {
    const overrides = themeOverrides?.[tone];
    const themeStyle: Record<string, string | number> = { "--ste-z-index-base": zIndexBase };
    if (overrides?.fontFamily !== undefined) themeStyle["--ste-font-family"] = overrides.fontFamily;
    if (overrides?.radius !== undefined) themeStyle["--ste-radius"] = overrides.radius;
    const colors = overrides?.colors;
    if (colors?.page) {
      themeStyle["--ste-background"] = colors.page.background;
      themeStyle["--ste-foreground"] = colors.page.foreground;
    }
    if (colors?.surface) {
      themeStyle["--ste-surface"] = colors.surface.background;
      themeStyle["--ste-surface-foreground"] = colors.surface.foreground;
    }
    if (colors?.primary) {
      themeStyle["--ste-primary"] = colors.primary.background;
      themeStyle["--ste-primary-foreground"] = colors.primary.foreground;
    }
    if (colors?.focusRing !== undefined) themeStyle["--ste-ring"] = colors.focusRing;
    return {
      rootElement,
      portalContainer,
      attributes: {
        "data-ste-ui": BUILD_SCOPE_ID,
        "data-appearance": appearance,
        "data-tone": tone,
        "data-reduce-transparency": reduceTransparency,
      },
      themeStyle: themeStyle as React.CSSProperties,
    };
  }, [
    rootElement,
    portalContainer,
    appearance,
    tone,
    themeOverrides,
    reduceTransparency,
    zIndexBase,
  ]);

  return (
    <UIContext.Provider value={scope}>
      <div
        {...props}
        {...scope.attributes}
        data-slot="ui-root"
        ref={setRootRef}
        style={{ ...style, ...scope.themeStyle }}
      >
        {children}
      </div>
    </UIContext.Provider>
  );
}

/** Internal bridge: portals keep their primitive's context and DOM lifecycle. */
export function useUIPortal() {
  const scope = React.useContext(UIContext);
  if (!scope) throw new Error("UI overlays must be rendered inside a UIRoot.");
  if (!scope.rootElement) return null;
  const container = scope.portalContainer ?? scope.rootElement.ownerDocument.body;
  if (!container.isConnected || container.ownerDocument !== scope.rootElement.ownerDocument) {
    throw new Error("UIRoot portalContainer must be connected and belong to the root's document.");
  }
  return { container, ...scope.attributes, style: scope.themeStyle };
}

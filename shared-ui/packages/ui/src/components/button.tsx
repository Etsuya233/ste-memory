"use client";

import { Button as ButtonPrimitive } from "@base-ui/react/button";
import type * as React from "react";

export type ButtonProps = React.ComponentPropsWithRef<typeof ButtonPrimitive> & {
  variant?: "default" | "outline" | "secondary" | "ghost" | "destructive" | "link";
  size?: "default" | "xs" | "sm" | "lg" | "icon" | "icon-xs" | "icon-sm" | "icon-lg";
};

export function Button({ variant = "default", size = "default", ...props }: ButtonProps) {
  return <ButtonPrimitive {...props} data-slot="button" data-variant={variant} data-size={size} />;
}

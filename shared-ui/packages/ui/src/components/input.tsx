"use client";

import * as React from "react";
import { Input as InputPrimitive } from "@base-ui/react/input";

export type InputProps = React.ComponentPropsWithRef<typeof InputPrimitive>;

export function Input(props: InputProps) {
  return <InputPrimitive {...props} data-slot="input" />;
}

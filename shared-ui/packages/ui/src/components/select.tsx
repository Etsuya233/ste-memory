"use client";

import * as React from "react";
import { Select as SelectPrimitive } from "@base-ui/react/select";
import { CheckIcon, ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import { useUIPortal } from "../root/ui-root";

export const Select = SelectPrimitive.Root;
export type SelectProps<
  Value,
  Multiple extends boolean | undefined = false,
> = SelectPrimitive.Root.Props<Value, Multiple>;

export function SelectGroup(props: React.ComponentPropsWithRef<typeof SelectPrimitive.Group>) {
  return <SelectPrimitive.Group {...props} data-slot="select-group" />;
}
export function SelectValue(props: React.ComponentPropsWithRef<typeof SelectPrimitive.Value>) {
  return <SelectPrimitive.Value {...props} data-slot="select-value" />;
}
export type SelectTriggerProps = React.ComponentPropsWithRef<typeof SelectPrimitive.Trigger> & {
  size?: "sm" | "default";
};
export function SelectTrigger({ size = "default", children, ...props }: SelectTriggerProps) {
  return (
    <SelectPrimitive.Trigger {...props} data-slot="select-trigger" data-size={size}>
      {children}
      <SelectPrimitive.Icon
        data-slot="select-icon"
        render={<ChevronDownIcon aria-hidden="true" />}
      />
    </SelectPrimitive.Trigger>
  );
}
type SelectPositionProps = Pick<
  React.ComponentProps<typeof SelectPrimitive.Positioner>,
  "side" | "sideOffset" | "align" | "alignOffset" | "alignItemWithTrigger"
>;
export type SelectContentProps = React.ComponentPropsWithRef<typeof SelectPrimitive.Popup> &
  SelectPositionProps;
export function SelectContent({
  children,
  side = "bottom",
  sideOffset = 4,
  align = "center",
  alignOffset = 0,
  alignItemWithTrigger = true,
  ...props
}: SelectContentProps) {
  const portal = useUIPortal();
  if (!portal) return null;
  return (
    <SelectPrimitive.Portal {...portal} data-slot="select-portal">
      <SelectPrimitive.Positioner
        side={side}
        sideOffset={sideOffset}
        align={align}
        alignOffset={alignOffset}
        alignItemWithTrigger={alignItemWithTrigger}
        data-slot="select-positioner"
      >
        <SelectPrimitive.Popup
          {...props}
          data-slot="select-content"
          data-align-trigger={alignItemWithTrigger}
        >
          <SelectScrollUpButton />
          <SelectPrimitive.List data-slot="select-list">{children}</SelectPrimitive.List>
          <SelectScrollDownButton />
        </SelectPrimitive.Popup>
      </SelectPrimitive.Positioner>
    </SelectPrimitive.Portal>
  );
}
export function SelectLabel(props: React.ComponentPropsWithRef<typeof SelectPrimitive.GroupLabel>) {
  return <SelectPrimitive.GroupLabel {...props} data-slot="select-label" />;
}
export function SelectItem({
  children,
  ...props
}: React.ComponentPropsWithRef<typeof SelectPrimitive.Item>) {
  return (
    <SelectPrimitive.Item {...props} data-slot="select-item">
      <SelectPrimitive.ItemText data-slot="select-item-text">{children}</SelectPrimitive.ItemText>
      <SelectPrimitive.ItemIndicator data-slot="select-item-indicator">
        <CheckIcon aria-hidden="true" />
      </SelectPrimitive.ItemIndicator>
    </SelectPrimitive.Item>
  );
}
export function SelectSeparator(
  props: React.ComponentPropsWithRef<typeof SelectPrimitive.Separator>,
) {
  return <SelectPrimitive.Separator {...props} data-slot="select-separator" />;
}
export function SelectScrollUpButton(
  props: React.ComponentPropsWithRef<typeof SelectPrimitive.ScrollUpArrow>,
) {
  return (
    <SelectPrimitive.ScrollUpArrow {...props} data-slot="select-scroll-up-button">
      <ChevronUpIcon aria-hidden="true" />
    </SelectPrimitive.ScrollUpArrow>
  );
}
export function SelectScrollDownButton(
  props: React.ComponentPropsWithRef<typeof SelectPrimitive.ScrollDownArrow>,
) {
  return (
    <SelectPrimitive.ScrollDownArrow {...props} data-slot="select-scroll-down-button">
      <ChevronDownIcon aria-hidden="true" />
    </SelectPrimitive.ScrollDownArrow>
  );
}

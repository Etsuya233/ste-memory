"use client";

import * as React from "react";
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { XIcon } from "lucide-react";
import { useUIPortal } from "../root/ui-root";
import { Button } from "./button";

export const Dialog = DialogPrimitive.Root;
export type DialogProps = React.ComponentProps<typeof DialogPrimitive.Root>;

export function DialogTrigger(props: React.ComponentPropsWithRef<typeof DialogPrimitive.Trigger>) {
  return <DialogPrimitive.Trigger {...props} data-slot="dialog-trigger" />;
}
export function DialogClose(props: React.ComponentPropsWithRef<typeof DialogPrimitive.Close>) {
  return <DialogPrimitive.Close {...props} data-slot="dialog-close" />;
}
export type DialogPortalProps = Omit<
  React.ComponentPropsWithRef<typeof DialogPrimitive.Portal>,
  "container"
>;
export function DialogPortal({ style, ...props }: DialogPortalProps) {
  const portal = useUIPortal();
  if (!portal) return null;
  return (
    <DialogPrimitive.Portal
      {...props}
      {...portal}
      data-slot="dialog-portal"
      style={(state) => ({
        ...(typeof style === "function" ? style(state) : style),
        ...portal.style,
      })}
    />
  );
}
export function DialogOverlay(props: React.ComponentPropsWithRef<typeof DialogPrimitive.Backdrop>) {
  return <DialogPrimitive.Backdrop {...props} data-slot="dialog-overlay" />;
}
export type DialogContentProps = React.ComponentPropsWithRef<typeof DialogPrimitive.Popup> & {
  showCloseButton?: boolean;
};
export function DialogContent({ children, showCloseButton = true, ...props }: DialogContentProps) {
  return (
    <DialogPortal>
      <DialogOverlay />
      <DialogPrimitive.Popup {...props} data-slot="dialog-content">
        {children}
        {showCloseButton ? (
          <DialogPrimitive.Close
            render={<Button variant="ghost" size="icon-sm" />}
            data-slot="dialog-close"
            data-icon-close="true"
            aria-label="Close"
          >
            <XIcon aria-hidden="true" />
          </DialogPrimitive.Close>
        ) : null}
      </DialogPrimitive.Popup>
    </DialogPortal>
  );
}
export function DialogHeader(props: React.ComponentPropsWithRef<"div">) {
  return <div {...props} data-slot="dialog-header" />;
}
export type DialogFooterProps = React.ComponentPropsWithRef<"div"> & { showCloseButton?: boolean };
export function DialogFooter({ children, showCloseButton = false, ...props }: DialogFooterProps) {
  return (
    <div {...props} data-slot="dialog-footer">
      {children}
      {showCloseButton ? (
        <DialogPrimitive.Close render={<Button variant="outline" />}>Close</DialogPrimitive.Close>
      ) : null}
    </div>
  );
}
export function DialogTitle(props: React.ComponentPropsWithRef<typeof DialogPrimitive.Title>) {
  return <DialogPrimitive.Title {...props} data-slot="dialog-title" />;
}
export function DialogDescription(
  props: React.ComponentPropsWithRef<typeof DialogPrimitive.Description>,
) {
  return <DialogPrimitive.Description {...props} data-slot="dialog-description" />;
}

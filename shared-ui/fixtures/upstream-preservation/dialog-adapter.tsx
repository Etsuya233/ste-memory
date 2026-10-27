import * as React from "react";
import { Dialog as BaseDialog } from "@base-ui/react/dialog";
import { useUIPortal } from "../../packages/ui/src/root/ui-root";

// The bundle redirects only the pristine shadcn Dialog import to this adapter.
// Every Base UI part keeps its original API; Portal adds the host scope.
const Portal = React.forwardRef<
  HTMLDivElement,
  React.ComponentPropsWithoutRef<typeof BaseDialog.Portal>
>(function ScopedDialogPortal({ style, container, ...props }, ref) {
  const portal = useUIPortal();
  if (!portal) return null;
  if (container !== undefined && container !== portal.container) {
    throw new Error("Configure the proof portal container on UIRoot.");
  }
  return (
    <BaseDialog.Portal
      {...props}
      {...portal}
      ref={ref}
      style={(state) => ({
        ...(typeof style === "function" ? style(state) : style),
        ...portal.style,
      })}
    />
  );
});

export const Dialog: typeof BaseDialog = { ...BaseDialog, Portal };

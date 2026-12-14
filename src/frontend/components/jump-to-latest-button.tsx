import { MessageScroller } from "@shadcn/react/message-scroller";
import { ArrowDown } from "lucide-react";
import { Button } from "../primitives/button.tsx";

export function JumpToLatestButton({ action, label }: { action: string; label: string }) {
  return (
    <MessageScroller.Button
      render={<Button size="sm" />}
      data-action={action}
      className="ste:absolute ste:bottom-3 ste:left-1/2 ste:z-10 ste:-translate-x-1/2 ste:border-border ste:bg-popover ste:text-popover-foreground ste:shadow-md ste:hover:bg-muted ste:data-[active=false]:hidden"
    >
      <ArrowDown data-icon="inline-start" />
      {label}
    </MessageScroller.Button>
  );
}

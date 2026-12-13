// Adapted from shadcn/ui base-luma registry; preset beEgoEQi.
"use client";

import { Slider as SliderPrimitive } from "@base-ui/react/slider";
import { cn } from "./utils.ts";

/** Single-value slider. The accessible name and units belong to the thumb's input. */
export function Slider({
  className,
  "aria-label": label,
  "aria-valuetext": valueText,
  ...props
}: SliderPrimitive.Root.Props<number>) {
  return (
    <SliderPrimitive.Root
      data-slot="slider"
      className={cn("ste:min-w-0 ste:data-horizontal:w-full ste:data-vertical:h-full", className)}
      thumbAlignment="edge"
      {...props}
    >
      <SliderPrimitive.Control
        data-slot="slider-control"
        className="ste:relative ste:flex ste:w-full ste:cursor-pointer ste:touch-none ste:items-center ste:select-none ste:data-disabled:cursor-default ste:data-disabled:opacity-50 ste:data-horizontal:h-11 ste:data-vertical:h-full ste:data-vertical:min-h-40 ste:data-vertical:w-11 ste:data-vertical:flex-col"
      >
        <SliderPrimitive.Track
          data-slot="slider-track"
          className="ste:relative ste:grow ste:overflow-hidden ste:rounded-full ste:bg-foreground/20 ste:data-horizontal:h-2 ste:data-horizontal:w-full ste:data-vertical:h-full ste:data-vertical:w-2"
        >
          <SliderPrimitive.Indicator
            data-slot="slider-range"
            className="ste:bg-primary ste:data-horizontal:h-full ste:data-vertical:w-full"
          />
        </SliderPrimitive.Track>
        <SliderPrimitive.Thumb
          data-slot="slider-thumb"
          aria-label={label}
          aria-valuetext={valueText}
          className="ste:block ste:h-4 ste:w-6 ste:shrink-0 ste:rounded-full ste:bg-background ste:shadow-md ste:ring-1 ste:ring-foreground/45 ste:transition-shadow ste:hover:ring-4 ste:hover:ring-ring/40 ste:focus-within:ring-4 ste:focus-within:ring-ring/60 ste:data-vertical:h-6 ste:data-vertical:w-4"
        />
      </SliderPrimitive.Control>
    </SliderPrimitive.Root>
  );
}

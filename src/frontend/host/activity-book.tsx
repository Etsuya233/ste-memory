import { useId, useSyncExternalStore } from "react";

/*! Adapted book-open and pen from Font Awesome Free 6.7.2 by Fonticons, Inc.
 * https://fontawesome.com/ — CC BY 4.0 https://creativecommons.org/licenses/by/4.0/
 * Added a turning page, animated pen and transparent cutouts for STE-Memory. */
const book =
  "M249.6 471.5c10.8 3.8 22.4-4.1 22.4-15.5l0-377.4c0-4.2-1.6-8.4-5-11C247.4 52 202.4 32 144 32C93.5 32 46.3 45.3 18.1 56.1C6.8 60.5 0 71.7 0 83.8L0 454.1c0 11.9 12.8 20.2 24.1 16.5C55.6 460.1 105.5 448 144 448c33.9 0 79 14 105.6 23.5zm76.8 0C353 462 398.1 448 432 448c38.5 0 88.4 12.1 119.9 22.6c11.3 3.8 24.1-4.6 24.1-16.5l0-370.3c0-12.1-6.8-23.3-18.1-27.6C529.7 45.3 482.5 32 432 32c-58.4 0-103.4 20-123 35.6c-3.3 2.6-5 6.8-5 11L304 456c0 11.4 11.7 19.3 22.4 15.5z";
const pen =
  "M362.7 19.3L314.3 67.7 444.3 197.7l48.4-48.4c25-25 25-65.5 0-90.5L453.3 19.3c-25-25-65.5-25-90.5 0zm-71 71L58.6 323.5c-10.4 10.4-18 23.3-22.2 37.4L1 481.2C-1.5 489.7 .8 498.8 7 505s15.3 8.5 23.7 6.1l120.3-35.4c14.1-4.2 27-11.8 37.4-22.2L421.7 220.3 291.7 90.3z";

// 书脊固定，外侧两角沿弧线抬起；中间控制点让纸页弯曲。
function pageAt(t: number) {
  const angle = Math.PI * (t - Math.sin(2 * Math.PI * t) * 0.066);
  const width = Math.cos(angle);
  const lift = Math.sin(angle);
  const x = 288 + 253 * width;
  const top = 62 - 105 * lift;
  const bottom = 447 - 116 * lift;
  const inset = 17 * width;
  const arc = 288 + 142 * width - 12 * lift;
  const edge = 288 + 141 * width - 9 * lift;
  const point = (x: number, y: number) => `${Math.round(x)} ${Math.round(y)}`;
  return [
    "M288 89",
    `Q${point(arc, 6 - 68 * lift)} ${point(x - inset, top - 5)}`,
    `Q${point(x, top - 1)} ${point(x, top + 15)}`,
    `L${point(x, bottom - 15)}`,
    `Q${point(x, bottom + 5)} ${point(x - inset, bottom)}`,
    `Q${point(edge, 409 - 113 * lift)} 288 456Z`,
  ].join(" ");
}

const pages = Array.from({ length: 29 }, (_, i) => pageAt(i / 28)).join(";");
const strokes =
  "342 249;361 234;392 240;370 262;355 281;381 270;406 275;378 299;366 315;393 306;420 308;420 308;407 285;375 255;342 249";

const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)");
function subscribeMotion(listener: () => void) {
  const media = reducedMotion();
  media.addEventListener("change", listener);
  return () => media.removeEventListener("change", listener);
}
const prefersReducedMotion = () => reducedMotion().matches;

export function ActivityBook({ activity }: { activity: "reading" | "writing" }) {
  const id = `ste-memory-book-${useId()}`;
  const animate = !useSyncExternalStore(subscribeMotion, prefersReducedMotion);
  const reading = activity === "reading";
  const fade = reading && animate && (
    <animate
      attributeName="opacity"
      values="0;1;1;0"
      keyTimes="0;0.19;0.81;1"
      dur="0.96s"
      repeatCount="indefinite"
    />
  );
  return (
    <svg viewBox="-32 -64 640 640" fill="currentColor" aria-hidden="true" focusable="false">
      <defs>
        <g id={id}>
          {reading ? (
            <path d={pageAt(0.31)}>
              {animate && (
                <animate attributeName="d" values={pages} dur="0.96s" repeatCount="indefinite" />
              )}
            </path>
          ) : (
            <g transform="translate(368 273)">
              {animate && (
                <animateTransform
                  attributeName="transform"
                  type="translate"
                  values={strokes}
                  dur="1.28s"
                  repeatCount="indefinite"
                />
              )}
              <path transform="rotate(-11) scale(.535) translate(0 -512)" d={pen} />
            </g>
          )}
        </g>
        <mask id={`${id}-cut`} maskUnits="userSpaceOnUse" x="-32" y="-64" width="640" height="640">
          <rect x="-32" y="-64" width="640" height="640" fill="white" />
          <use
            href={`#${id}`}
            stroke="black"
            fill="black"
            strokeWidth={reading ? 78 : 122}
            strokeLinejoin="round"
          >
            {fade}
          </use>
        </mask>
      </defs>
      <path mask={`url(#${id}-cut)`} d={book} />
      <use
        href={`#${id}`}
        stroke="currentColor"
        strokeWidth={reading ? 10 : 0}
        strokeLinejoin="round"
      >
        {fade}
      </use>
    </svg>
  );
}

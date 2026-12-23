"use client";

import {
  type CSSProperties,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

export interface DrinkLegendItem {
  readonly id: string;
  readonly labelEs: string;
  readonly percentage: number;
  readonly swatchColor: string;
}

export interface DrinkCupProps {
  recipeKey: string;
  temperature: "hot" | "cold";
  cumulativeLevels: readonly [number, number, number];
  middleColor: string;
  foamColor: string;
  iceCubeCount: 0 | 2 | 4 | 6;
  sparkling: boolean;
  iceCream?: "chocolate" | "vanilla";
  sweetnessGrainBurst?: number;
  sweetnessGrainCount?: number;
  interactive?: boolean;
  size?: "hero" | "thumb";
  ariaLabel?: string;
}

const ICE_SPOTS: ReadonlyArray<readonly [number, number, number]> = [
  [112, 117, -17],
  [181, 132, 23],
  [155, 100, 12],
  [146, 154, -28],
  [193, 98, -9],
  [111, 172, 18],
];

const BUBBLE_INDICES = Array.from({ length: 18 }, (_, index) => index);

export function computeCupSurfaceY(level: number): number {
  return Number((218 - 1.56 * level).toFixed(2));
}

function readPrefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function subscribePrefersReducedMotion(onStoreChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => {};
  }
  const mql = window.matchMedia("(prefers-reduced-motion: reduce)");
  mql.addEventListener("change", onStoreChange);
  return () => {
    mql.removeEventListener("change", onStoreChange);
  };
}

function usePrefersReducedMotion(): boolean {
  return useSyncExternalStore(
    subscribePrefersReducedMotion,
    readPrefersReducedMotion,
    () => false,
  );
}

interface IceMotionState {
  recipeKey: string;
  iceCubeCount: number;
  sweetnessGrainBurst: number;
  dropStartIndex: number;
  activeSugarBurst: number;
}

export function DrinkCup({
  recipeKey,
  temperature,
  cumulativeLevels,
  middleColor,
  foamColor,
  iceCubeCount,
  sparkling,
  iceCream,
  sweetnessGrainBurst = 0,
  sweetnessGrainCount = 12,
  interactive = false,
  size = "hero",
  ariaLabel,
}: DrinkCupProps) {
  const rawId = useId().replace(/:/g, "");
  const clipId = `cp-cup-clip-${rawId}`;
  const dotsId = `cp-cup-dots-${rawId}`;
  const brewId = `cp-cup-brew-${rawId}`;

  const reducedMotion = usePrefersReducedMotion();

  const [motionState, setMotionState] = useState<IceMotionState>(() => ({
    recipeKey,
    iceCubeCount,
    sweetnessGrainBurst,
    dropStartIndex: interactive ? 0 : iceCubeCount,
    activeSugarBurst: 0,
  }));

  let dropStartIndex = motionState.dropStartIndex;
  let activeSugarBurst = motionState.activeSugarBurst;

  if (
    motionState.recipeKey !== recipeKey ||
    motionState.iceCubeCount !== iceCubeCount ||
    motionState.sweetnessGrainBurst !== sweetnessGrainBurst
  ) {
    if (motionState.recipeKey !== recipeKey) {
      dropStartIndex = interactive ? 0 : iceCubeCount;
      activeSugarBurst = 0;
    } else if (iceCubeCount > motionState.iceCubeCount) {
      dropStartIndex = interactive ? motionState.iceCubeCount : iceCubeCount;
      activeSugarBurst = 0;
    } else {
      dropStartIndex = iceCubeCount;
      activeSugarBurst =
        interactive && sweetnessGrainBurst > motionState.sweetnessGrainBurst
          ? sweetnessGrainBurst
          : 0;
    }

    setMotionState({
      recipeKey,
      iceCubeCount,
      sweetnessGrainBurst,
      dropStartIndex,
      activeSugarBurst,
    });
  }

  const coffeeRef = useRef<SVGGElement | null>(null);
  const middleRef = useRef<SVGGElement | null>(null);
  const foamRef = useRef<SVGGElement | null>(null);
  const previousLevelsRef = useRef<readonly [number, number, number] | null>(
    null,
  );

  const [coffeeLevel, middleLevel, foamLevel] = cumulativeLevels;

  useEffect(() => {
    const previous = previousLevelsRef.current;
    previousLevelsRef.current = [coffeeLevel, middleLevel, foamLevel];

    if (!interactive || !previous || readPrefersReducedMotion()) {
      return;
    }

    const entries: Array<{
      element: SVGGElement | null;
      fromLevel: number;
      toLevel: number;
    }> = [
      { element: coffeeRef.current, fromLevel: previous[0], toLevel: coffeeLevel },
      { element: middleRef.current, fromLevel: previous[1], toLevel: middleLevel },
      { element: foamRef.current, fromLevel: previous[2], toLevel: foamLevel },
    ];

    for (const entry of entries) {
      if (!entry.element || typeof entry.element.animate !== "function") {
        continue;
      }
      const fromY = computeCupSurfaceY(entry.fromLevel);
      const toY = computeCupSurfaceY(entry.toLevel);
      if (Math.abs(fromY - toY) <= 0.1) {
        continue;
      }
      entry.element.animate(
        [
          { transform: `translateY(${fromY}px)` },
          { transform: `translateY(${toY}px)` },
        ],
        {
          duration: 650,
          easing: "cubic-bezier(.22,.7,.3,1)",
        },
      );
    }
  }, [coffeeLevel, middleLevel, foamLevel, interactive]);

  const isCold = temperature === "cold";
  const rimY = isCold ? 51 : 62;
  const cupShape = `M65 ${rimY} Q150 ${rimY - 19} 235 ${rimY} L218 211 Q150 237 82 211 Z`;

  // Back-to-front painter order: foam (highest cumulative level) -> middle -> coffee (lowest)
  const layerSpecs = [
    {
      id: "foam" as const,
      ref: foamRef,
      level: foamLevel,
      fill: foamColor,
      isFoam: true,
      hidden: foamLevel === 0,
    },
    {
      id: "middle" as const,
      ref: middleRef,
      level: middleLevel,
      fill: middleColor,
      isFoam: false,
      hidden: middleLevel === 0,
    },
    {
      id: "coffee" as const,
      ref: coffeeRef,
      level: coffeeLevel,
      fill: `url(#${brewId})`,
      isFoam: false,
      hidden: coffeeLevel === 0,
    },
  ];

  const showSugarGrains =
    interactive &&
    !reducedMotion &&
    activeSugarBurst > 0 &&
    sweetnessGrainCount > 0;

  const sizeClass =
    size === "thumb"
      ? "h-16 w-16 shrink-0"
      : "mx-auto block h-[clamp(185px,27vh,280px)] w-full max-w-[300px]";

  return (
    <div
      className={`relative select-none ${size === "thumb" ? "inline-flex" : "w-full"}`}
      data-cup-stage={size}
      data-reduced-motion={reducedMotion ? "true" : "false"}
    >
      {showSugarGrains ? (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-2 bottom-0 z-10 overflow-hidden"
        >
          {Array.from({ length: sweetnessGrainCount }, (_, idx) => (
            <span
              key={`${activeSugarBurst}-${idx}`}
              data-sugar-grain="true"
              className="cp-sugar-grain inline-block"
              style={{
                position: "absolute",
                width: "6px",
                height: "6px",
                backgroundColor: "#ffffff",
                border: "1px solid #9c5d26",
                top: 0,
                left: `${44 + ((idx * 7) % 13)}%`,
                animationDelay: `${idx * 16}ms`,
              }}
            />
          ))}
        </div>
      ) : null}

      <svg
        viewBox="0 0 300 250"
        className={sizeClass}
        {...(ariaLabel
          ? { role: "img", "aria-label": ariaLabel }
          : { "aria-hidden": true })}
      >
        <defs>
          <clipPath id={clipId}>
            <path d={cupShape} />
          </clipPath>
          <pattern
            id={dotsId}
            width="4"
            height="4"
            patternUnits="userSpaceOnUse"
          >
            <circle r="1" cx="2" cy="2" fill="#381b13" />
          </pattern>
          <linearGradient id={brewId} x2="0" y2="1">
            <stop stopColor="#e78118" />
            <stop offset="0.4" stopColor="#923007" />
            <stop offset="0.85" stopColor="#471808" />
            <stop offset="1" stopColor="#bf4809" />
          </linearGradient>
        </defs>

        <ellipse
          cx="150"
          cy="224"
          rx="104"
          ry="12"
          fill={`url(#${dotsId})`}
          opacity="0.55"
        />

        <g stroke="#381b13" strokeWidth="3.5" strokeLinejoin="round">
          {!isCold ? (
            <path
              data-cup-handle="true"
              d={`M228 ${rimY + 14} C300 ${rimY - 10} 283 190 220 192 L221 175 Q282 ${rimY + 18} 228 ${rimY + 32}Z`}
              fill="#fff8df"
            />
          ) : null}

          <path d={cupShape} fill="#fff8de" fillOpacity="0.6" />

          <g clipPath={`url(#${clipId})`} stroke="none">
            {layerSpecs.map((layer) => (
              <g
                key={layer.id}
                ref={layer.ref}
                data-cup-layer={layer.id}
                data-level={layer.level}
                style={{
                  transform: `translateY(${computeCupSurfaceY(layer.level)}px)`,
                  opacity: layer.hidden ? 0 : 1,
                }}
              >
                <path
                  d="M60 0 Q105 -6 150 0 T240 0 V180 H60Z"
                  fill={layer.fill}
                />
                <path
                  d="M60 0 Q105 -6 150 0 T240 0"
                  fill="none"
                  stroke="#814216"
                  strokeWidth="1.6"
                />
                {layer.isFoam ? (
                  <>
                    <path
                      d="M71 5 Q140 17 225 4V12Q150 23 71 12Z"
                      fill="#f4e6d0"
                    />
                    <g fill="#ebd5ac">
                      <circle cx="112" cy="7" r="3" />
                      <circle cx="121" cy="4" r="2" />
                      <circle cx="181" cy="12" r="3" />
                    </g>
                  </>
                ) : null}
              </g>
            ))}

            {sparkling
              ? BUBBLE_INDICES.map((idx) => (
                  <circle
                    key={idx}
                    data-cup-bubble="true"
                    className="cp-cup-bubble"
                    cx={88 + ((idx * 37) % 126)}
                    cy={109 + ((idx * 23) % 76)}
                    r={1.4 + (idx % 3)}
                    fill="#ffffff88"
                    stroke="#ffffff"
                    strokeWidth="1"
                    style={{ animationDelay: `-${(idx * 0.21).toFixed(2)}s` }}
                  />
                ))
              : null}

            {isCold ? (
              <path
                d="M211 94L222 80L209 214H182Z"
                fill={`url(#${dotsId})`}
                opacity="0.35"
              />
            ) : null}

            <path
              d={`M78 ${rimY + 9} L94 201 M218 ${rimY + 12}l-12 122`}
              stroke="#ffffff"
              strokeWidth="6"
              opacity="0.72"
            />
            <path
              d="M75 207Q150 230 226 207"
              stroke="#ffda8a"
              strokeWidth="6"
              fill="none"
            />
          </g>

          <ellipse cx="150" cy={rimY} rx="85" ry="11" fill="none" />

          {ICE_SPOTS.slice(0, iceCubeCount).map(([x, y, angle], index) => {
            const isDropping =
              interactive && !reducedMotion && index >= dropStartIndex;
            const delaySeconds = isDropping
              ? ((index - dropStartIndex) * 0.105 + 0.08).toFixed(3)
              : "0";
            const cubeStyle = {
              "--cp-drop": `-${y + 25}px`,
              animationDelay: `${delaySeconds}s`,
            } as CSSProperties;

            return (
              <g
                key={index}
                data-ice-cube={index}
                data-dropping={isDropping ? "true" : "false"}
                className={`cp-cube${isDropping ? " cp-cube-dropping" : ""}`}
                style={cubeStyle}
              >
                <g
                  transform={`translate(${x} ${y}) rotate(${angle})`}
                  stroke="none"
                  strokeLinejoin="round"
                >
                  <rect
                    x="-18"
                    y="-18"
                    width="36"
                    height="36"
                    rx="8"
                    fill="#d4f6ff"
                    fillOpacity="0.44"
                    stroke="#563322"
                    strokeWidth="1.8"
                  />
                  <path
                    d="M-15 11L12 -14V10L8 14H-12Z"
                    fill="#ffffff"
                    fillOpacity="0.32"
                  />
                  <path
                    d="M-12 0V-8L-8 -12H5M9 12L12 9"
                    stroke="#ffffff"
                    strokeWidth="4"
                    strokeLinecap="round"
                    fill="none"
                  />
                </g>
              </g>
            );
          })}

          {iceCream ? (
            <g data-testid="ice-cream-scoop" data-flavor={iceCream} transform="translate(0 70)">
              <path
                d="M116 74 C108 68 111 57 120 54 C118 40 130 30 141 32 C148 20 165 24 169 34 C182 31 191 42 188 53 C198 58 199 69 190 75 Z"
                fill={iceCream === "chocolate" ? "#95512f" : "#fff1c8"}
                stroke="#563322"
                strokeWidth="3"
              />
              <path d="M124 58 Q129 46 140 46 M157 36 Q169 36 175 46" fill="none" stroke={iceCream === "chocolate" ? "#c78960" : "#ffffff"} strokeWidth="4" strokeLinecap="round" />
              <path d="M119 74 Q150 83 188 74" fill="none" stroke="#563322" strokeWidth="2" />
            </g>
          ) : null}

          {!isCold && interactive ? (
            <path
              data-cup-steam="true"
              className="cp-cup-steam"
              d={`M123 ${rimY - 18}q14 -10 1 -23t5 -21M157 ${rimY - 20}q18 -14 4 -28t3 -22`}
              stroke="#bf5a20"
              fill="none"
            />
          ) : null}
        </g>

        {interactive ? (
          <path
            d="M36 44q0 21 16 22q-16 1 -16 22q0 -21 -16 -22q16 -1 16 -22 M260 156q0 21 16 22q-16 1 -16 22q0 -21 -16 -22q16 -1 16 -22 M248 46l14 -17M255 58l20 -6"
            fill="none"
            stroke="#b42312"
            strokeWidth="4"
          />
        ) : null}
      </svg>
    </div>
  );
}

export interface DrinkLegendProps {
  segments: readonly DrinkLegendItem[];
}

export function DrinkLegend({ segments }: DrinkLegendProps) {
  return (
    <div
      className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-xs font-semibold text-[var(--cp-ink)] sm:text-sm"
      aria-live="polite"
    >
      {segments.map((segment) => (
        <span key={segment.id} className="inline-flex items-center gap-1.5">
          <span
            aria-hidden="true"
            className="inline-block h-2.5 w-2.5 shrink-0 rounded-full border border-[var(--cp-ink)]"
            style={{ backgroundColor: segment.swatchColor }}
          />
          <span>
            {segment.labelEs} {segment.percentage}%
          </span>
        </span>
      ))}
    </div>
  );
}

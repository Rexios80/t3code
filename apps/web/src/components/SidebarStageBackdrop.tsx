import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentIdentificationMode } from "@t3tools/contracts/settings";
import { useId } from "react";

import { APP_STAGE_LABEL } from "../branding";
import { resolveServerBackedAppStageLabel } from "../branding.logic";
import { primaryServerConfigAtom } from "../state/server";

export type SidebarStageBackdropVariant = "nightly" | "dev";
export type EnvironmentIdentificationPillLabel = "Dev" | "Nightly";

const STAGE_BACKDROP_VIEW_BOX = "0 0 8192 96";

export function resolveSidebarStageBackdropVariant(
  stageLabel: string,
  mode: EnvironmentIdentificationMode = "artwork",
): SidebarStageBackdropVariant | null {
  if (mode === "nightly-artwork") return "nightly";
  if (mode === "dev-artwork") return "dev";
  if (mode !== "artwork") return null;
  const normalized = stageLabel.trim().toLowerCase();
  if (normalized === "nightly") return "nightly";
  if (normalized === "dev") return "dev";
  return null;
}

export function resolveEnvironmentIdentificationPillLabel(
  stageLabel: string,
): EnvironmentIdentificationPillLabel | null {
  const normalized = stageLabel.trim().toLowerCase();
  // oxlint-disable-next-line t3code/no-untranslated-copy -- release channel names
  if (normalized === "dev") return "Dev";
  // oxlint-disable-next-line t3code/no-untranslated-copy -- release channel names
  if (normalized === "nightly") return "Nightly";
  return null;
}

export function useEnvironmentStageLabel(): string {
  const primaryServerVersion = useAtomValue(
    primaryServerConfigAtom,
    (config) => config?.environment.serverVersion ?? null,
  );

  return resolveServerBackedAppStageLabel({
    primaryServerVersion,
    fallbackStageLabel: APP_STAGE_LABEL,
  });
}

export function useSidebarStageBackdropVariant(
  mode: EnvironmentIdentificationMode,
): SidebarStageBackdropVariant | null {
  return resolveSidebarStageBackdropVariant(useEnvironmentStageLabel(), mode);
}

export function SidebarStageBackdrop({ variant }: { variant: SidebarStageBackdropVariant }) {
  return (
    <div
      aria-hidden
      className="sidebar-stage-backdrop pointer-events-none absolute inset-x-0 top-0 z-0 h-20 select-none overflow-hidden"
    >
      <StageBackdropArt variant={variant} />
    </div>
  );
}

function StageBackdropArt({ variant }: { variant: SidebarStageBackdropVariant }) {
  return variant === "nightly" ? <NightlySkyArt /> : <DevBlueprintArt />;
}

export function StageBackdropButtonArt({ variant }: { variant: SidebarStageBackdropVariant }) {
  return variant === "nightly" ? <NightlySkyArt compact /> : <DevBlueprintArt compact />;
}

const NIGHTLY_STARS: ReadonlyArray<{
  cx: number;
  cy: number;
  r: number;
  opacity: number;
}> = [
  { cx: 14, cy: 10, r: 0.6, opacity: 0.85 },
  { cx: 38, cy: 22, r: 0.4, opacity: 0.55 },
  { cx: 58, cy: 8, r: 0.5, opacity: 0.7 },
  { cx: 84, cy: 16, r: 0.4, opacity: 0.5 },
  { cx: 104, cy: 7, r: 0.6, opacity: 0.8 },
  { cx: 126, cy: 20, r: 0.4, opacity: 0.55 },
  { cx: 148, cy: 11, r: 0.5, opacity: 0.7 },
  { cx: 170, cy: 24, r: 0.4, opacity: 0.5 },
  { cx: 192, cy: 9, r: 0.6, opacity: 0.8 },
  { cx: 214, cy: 18, r: 0.4, opacity: 0.55 },
  { cx: 236, cy: 8, r: 0.5, opacity: 0.7 },
  { cx: 258, cy: 20, r: 0.45, opacity: 0.6 },
  { cx: 278, cy: 11, r: 0.55, opacity: 0.75 },
  { cx: 26, cy: 34, r: 0.4, opacity: 0.45 },
  { cx: 118, cy: 34, r: 0.4, opacity: 0.45 },
  { cx: 202, cy: 32, r: 0.4, opacity: 0.5 },
  { cx: 268, cy: 34, r: 0.4, opacity: 0.45 },
];

const NIGHTLY_SPARKLES: ReadonlyArray<{ x: number; y: number }> = [
  { x: 70, y: 28 },
  { x: 160, y: 36 },
  { x: 246, y: 26 },
];

function NightlySkyArt({ compact = false }: { compact?: boolean }) {
  const idPrefix = useId().replaceAll(":", "");
  const skyId = `${idPrefix}-stage-night-sky`;
  const glowCyanId = `${idPrefix}-stage-night-glow-cyan`;
  const glowMagentaId = `${idPrefix}-stage-night-glow-magenta`;
  const auroraAId = `${idPrefix}-stage-night-aurora-a`;
  const auroraBId = `${idPrefix}-stage-night-aurora-b`;
  const softId = `${idPrefix}-stage-night-soft`;
  const ribbonSoftId = `${idPrefix}-stage-night-ribbon-soft`;
  const starsId = `${idPrefix}-stage-night-stars`;
  const glowsId = `${idPrefix}-stage-night-glows`;
  const curtainsSoftId = `${idPrefix}-stage-night-curtains-soft`;
  const curtainsRibId = `${idPrefix}-stage-night-curtains-rib`;

  return (
    <svg
      data-stage-art="nightly"
      className="h-full w-full"
      fill="none"
      preserveAspectRatio="xMinYMin slice"
      viewBox={compact ? "96 0 8192 96" : STAGE_BACKDROP_VIEW_BOX}
      xmlns="http://www.w3.org/2000/svg"
    >
      <defs>
        <linearGradient
          id={skyId}
          x1="24"
          y1="0"
          x2="264"
          y2="96"
          gradientUnits="userSpaceOnUse"
          spreadMethod="reflect"
        >
          <stop style={{ stopColor: "var(--stage-night-bottom)" }} />
          <stop offset="0.5" style={{ stopColor: "var(--stage-night-mid)" }} />
          <stop offset="1" style={{ stopColor: "var(--stage-night-top)" }} />
        </linearGradient>
        <radialGradient
          id={glowCyanId}
          cx="0"
          cy="0"
          r="1"
          gradientTransform="translate(216 32) rotate(137) scale(140 84)"
          gradientUnits="userSpaceOnUse"
        >
          <stop style={{ stopColor: "var(--stage-night-glow-highlight)" }} stopOpacity="0.34" />
          <stop
            offset="0.5"
            style={{ stopColor: "var(--stage-night-glow-secondary)" }}
            stopOpacity="0.16"
          />
          <stop offset="1" style={{ stopColor: "var(--stage-night-bottom)" }} stopOpacity="0" />
        </radialGradient>
        <radialGradient
          id={glowMagentaId}
          cx="0"
          cy="0"
          r="1"
          gradientTransform="translate(510 26) rotate(145) scale(130 78)"
          gradientUnits="userSpaceOnUse"
        >
          <stop style={{ stopColor: "var(--stage-night-tertiary)" }} stopOpacity="0.28" />
          <stop
            offset="0.5"
            style={{ stopColor: "var(--stage-night-secondary)" }}
            stopOpacity="0.14"
          />
          <stop offset="1" style={{ stopColor: "var(--stage-night-bottom)" }} stopOpacity="0" />
        </radialGradient>
        <linearGradient id={auroraAId} x1="0" y1="0" x2="384" y2="0" gradientUnits="userSpaceOnUse">
          <stop
            offset="0"
            style={{ stopColor: "var(--stage-night-tertiary)" }}
            stopOpacity="0.48"
          />
          <stop
            offset="0.35"
            style={{ stopColor: "var(--stage-night-secondary)" }}
            stopOpacity="0.52"
          />
          <stop
            offset="0.7"
            style={{ stopColor: "var(--stage-night-highlight)" }}
            stopOpacity="0.46"
          />
          <stop
            offset="1"
            style={{ stopColor: "var(--stage-night-tertiary)" }}
            stopOpacity="0.48"
          />
        </linearGradient>
        <linearGradient id={auroraBId} x1="0" y1="0" x2="384" y2="0" gradientUnits="userSpaceOnUse">
          <stop
            offset="0"
            style={{ stopColor: "var(--stage-night-highlight)" }}
            stopOpacity="0.60"
          />
          <stop
            offset="0.35"
            style={{ stopColor: "var(--stage-night-glow-highlight)" }}
            stopOpacity="0.52"
          />
          <stop
            offset="0.68"
            style={{ stopColor: "var(--stage-night-secondary)" }}
            stopOpacity="0.54"
          />
          <stop
            offset="1"
            style={{ stopColor: "var(--stage-night-highlight)" }}
            stopOpacity="0.60"
          />
        </linearGradient>
        <filter id={softId} x="-48" y="-24" width="1632" height="144" filterUnits="userSpaceOnUse">
          <feGaussianBlur stdDeviation="6.5" />
        </filter>
        <filter
          id={ribbonSoftId}
          x="-48"
          y="-24"
          width="1632"
          height="144"
          filterUnits="userSpaceOnUse"
        >
          <feGaussianBlur stdDeviation="2.5" />
        </filter>
        <pattern id={starsId} width="288" height="96" patternUnits="userSpaceOnUse">
          <g style={{ fill: "var(--stage-night-line)" }}>
            {NIGHTLY_STARS.map((star) => (
              <circle
                key={`${star.cx}-${star.cy}`}
                cx={star.cx}
                cy={star.cy}
                r={star.r}
                fillOpacity={star.opacity}
              />
            ))}
          </g>
          <g
            style={{ stroke: "var(--stage-night-sparkle)" }}
            strokeLinecap="round"
            strokeOpacity="0.7"
            strokeWidth="0.6"
          >
            {NIGHTLY_SPARKLES.map((sparkle) => (
              <g key={`${sparkle.x}-${sparkle.y}`}>
                <path d={`M${sparkle.x - 1.5} ${sparkle.y}H${sparkle.x + 1.5}`} />
                <path d={`M${sparkle.x} ${sparkle.y - 1.5}V${sparkle.y + 1.5}`} />
              </g>
            ))}
          </g>
        </pattern>
        <pattern id={glowsId} width="640" height="96" patternUnits="userSpaceOnUse">
          <rect width="640" height="96" fill={`url(#${glowCyanId})`} />
          <rect width="640" height="96" fill={`url(#${glowMagentaId})`} />
        </pattern>
        <pattern id={curtainsSoftId} width="384" height="96" patternUnits="userSpaceOnUse">
          <path
            d="M0.0 82.0 L12.0 81.4 L24.0 80.5 L36.0 79.3 L48.0 77.8 L60.0 76.2 L72.0 74.7 L84.0 73.5 L96.0 72.9 L108.0 72.9 L120.0 73.6 L132.0 75.0 L144.0 77.1 L156.0 79.6 L168.0 82.3 L180.0 85.0 L192.0 87.4 L204.0 89.3 L216.0 90.5 L228.0 91.0 L240.0 90.7 L252.0 89.9 L264.0 88.7 L276.0 87.2 L288.0 85.8 L300.0 84.5 L312.0 83.4 L324.0 82.7 L336.0 82.4 L348.0 82.3 L360.0 82.2 L372.0 82.2 L384.0 82.0 L384.0 38.6 L372.0 39.1 L360.0 39.3 L348.0 39.3 L336.0 39.3 L324.0 39.4 L312.0 39.7 L300.0 40.3 L288.0 41.2 L276.0 42.5 L264.0 43.9 L252.0 45.3 L240.0 46.6 L228.0 47.6 L216.0 48.1 L204.0 48.0 L192.0 47.2 L180.0 45.9 L168.0 44.0 L156.0 41.8 L144.0 39.5 L132.0 37.2 L120.0 35.3 L108.0 33.8 L96.0 32.9 L84.0 32.6 L72.0 32.8 L60.0 33.6 L48.0 34.6 L36.0 35.8 L24.0 36.9 L12.0 37.9 L0.0 38.6 Z"
            fill={`url(#${auroraAId})`}
          />
          <path
            d="M0.0 85.5 L12.0 85.6 L24.0 85.5 L36.0 85.2 L48.0 84.8 L60.0 84.2 L72.0 83.7 L84.0 83.5 L96.0 83.7 L108.0 84.4 L120.0 85.6 L132.0 87.5 L144.0 89.8 L156.0 92.4 L168.0 95.1 L180.0 97.5 L192.0 99.5 L204.0 100.9 L216.0 101.5 L228.0 101.2 L240.0 100.1 L252.0 98.4 L264.0 96.2 L276.0 93.7 L288.0 91.3 L300.0 89.1 L312.0 87.4 L324.0 86.1 L336.0 85.3 L348.0 85.0 L360.0 85.0 L372.0 85.2 L384.0 85.5 L384.0 42.8 L372.0 42.4 L360.0 42.0 L348.0 41.5 L336.0 41.3 L324.0 41.4 L312.0 42.0 L300.0 43.0 L288.0 44.5 L276.0 46.4 L264.0 48.4 L252.0 50.5 L240.0 52.4 L228.0 53.8 L216.0 54.7 L204.0 55.0 L192.0 54.6 L180.0 53.5 L168.0 51.9 L156.0 50.0 L144.0 48.0 L132.0 46.0 L120.0 44.3 L108.0 43.0 L96.0 42.1 L84.0 41.7 L72.0 41.7 L60.0 42.0 L48.0 42.4 L36.0 42.7 L24.0 43.0 L12.0 43.0 L0.0 42.8 Z"
            fill={`url(#${auroraBId})`}
          />
        </pattern>
        <pattern id={curtainsRibId} width="384" height="96" patternUnits="userSpaceOnUse">
          <path
            d="M0.0 57.1 L12.0 56.4 L24.0 55.3 L36.0 54.1 L48.0 52.8 L60.0 51.5 L72.0 50.5 L84.0 49.9 L96.0 49.9 L108.0 50.5 L120.0 51.7 L132.0 53.4 L144.0 55.6 L156.0 58.0 L168.0 60.5 L180.0 62.7 L192.0 64.4 L204.0 65.6 L216.0 66.2 L228.0 66.2 L240.0 65.6 L252.0 64.5 L264.0 63.2 L276.0 61.9 L288.0 60.6 L300.0 59.5 L312.0 58.8 L324.0 58.3 L336.0 58.0 L348.0 57.9 L360.0 57.8 L372.0 57.6 L384.0 57.1"
            stroke={`url(#${auroraAId})`}
            strokeWidth="3.2"
            fill="none"
            strokeOpacity="0.65"
          />
          <path
            d="M0.0 69.8 L12.0 70.0 L24.0 70.0 L36.0 69.7 L48.0 69.2 L60.0 68.7 L72.0 68.3 L84.0 68.1 L96.0 68.3 L108.0 69.1 L120.0 70.5 L132.0 72.4 L144.0 74.6 L156.0 77.2 L168.0 79.7 L180.0 81.9 L192.0 83.6 L204.0 84.7 L216.0 85.0 L228.0 84.4 L240.0 83.1 L252.0 81.2 L264.0 78.9 L276.0 76.5 L288.0 74.2 L300.0 72.2 L312.0 70.6 L324.0 69.5 L336.0 69.0 L348.0 68.9 L360.0 69.1 L372.0 69.5 L384.0 69.8"
            stroke={`url(#${auroraBId})`}
            strokeWidth="3.8"
            fill="none"
            strokeOpacity="0.82"
          />
        </pattern>
      </defs>

      <rect width="100%" height="96" fill={`url(#${skyId})`} />
      <rect width="100%" height="96" fill={`url(#${glowsId})`} />
      <rect
        x="-48"
        y="0"
        width="1632"
        height="96"
        fill={`url(#${curtainsSoftId})`}
        filter={`url(#${softId})`}
      />
      <rect
        x="-48"
        y="0"
        width="1632"
        height="96"
        fill={`url(#${curtainsRibId})`}
        filter={`url(#${ribbonSoftId})`}
      />
      <rect width="100%" height="96" fill={`url(#${starsId})`} />
    </svg>
  );
}

function DevBlueprintArt({ compact = false }: { compact?: boolean }) {
  const idPrefix = useId().replaceAll(":", "");
  const paperId = `${idPrefix}-stage-bp-paper`;
  const glowId = `${idPrefix}-stage-bp-glow`;
  const celesteGlowId = `${idPrefix}-stage-bp-glow-celeste`;
  const violetGlowId = `${idPrefix}-stage-bp-glow-violet`;
  const minorGridId = `${idPrefix}-stage-bp-grid-minor`;
  const majorGridId = `${idPrefix}-stage-bp-grid-major`;
  const rulerId = `${idPrefix}-stage-bp-ruler`;
  const glowsId = `${idPrefix}-stage-bp-glows`;
  const annotationsId = `${idPrefix}-stage-bp-annotations`;

  return (
    <svg
      data-stage-art="blueprint"
      className="h-full w-full"
      fill="none"
      preserveAspectRatio="xMinYMin slice"
      viewBox={compact ? "64 0 8192 96" : STAGE_BACKDROP_VIEW_BOX}
      xmlns="http://www.w3.org/2000/svg"
    >
      <defs>
        <linearGradient
          id={paperId}
          x1="60"
          y1="0"
          x2="220"
          y2="96"
          gradientUnits="userSpaceOnUse"
          spreadMethod="reflect"
        >
          <stop style={{ stopColor: "var(--stage-art-bottom)" }} />
          <stop offset="0.5" style={{ stopColor: "var(--stage-art-mid)" }} />
          <stop offset="1" style={{ stopColor: "var(--stage-art-top)" }} />
        </linearGradient>
        <radialGradient
          id={glowId}
          cx="0"
          cy="0"
          r="1"
          gradientTransform="translate(216 14) rotate(137) scale(120 84)"
          gradientUnits="userSpaceOnUse"
        >
          <stop style={{ stopColor: "var(--stage-art-highlight)" }} stopOpacity="0.4" />
          <stop
            offset="0.52"
            style={{ stopColor: "var(--stage-art-secondary)" }}
            stopOpacity="0.16"
          />
          <stop offset="1" style={{ stopColor: "var(--stage-art-bottom)" }} stopOpacity="0" />
        </radialGradient>
        <radialGradient
          id={celesteGlowId}
          cx="0"
          cy="0"
          r="1"
          gradientTransform="translate(474 44) rotate(166) scale(156 92)"
          gradientUnits="userSpaceOnUse"
        >
          <stop style={{ stopColor: "var(--stage-art-celeste-highlight)" }} stopOpacity="0.34" />
          <stop
            offset="0.5"
            style={{ stopColor: "var(--stage-art-celeste-secondary)" }}
            stopOpacity="0.18"
          />
          <stop offset="1" style={{ stopColor: "var(--stage-art-bottom)" }} stopOpacity="0" />
        </radialGradient>
        <radialGradient
          id={violetGlowId}
          cx="0"
          cy="0"
          r="1"
          gradientTransform="translate(704 18) rotate(145) scale(132 88)"
          gradientUnits="userSpaceOnUse"
        >
          <stop style={{ stopColor: "var(--stage-art-violet-highlight)" }} stopOpacity="0.3" />
          <stop
            offset="0.52"
            style={{ stopColor: "var(--stage-art-tertiary)" }}
            stopOpacity="0.14"
          />
          <stop offset="1" style={{ stopColor: "var(--stage-art-bottom)" }} stopOpacity="0" />
        </radialGradient>
        <pattern id={minorGridId} width="8" height="8" patternUnits="userSpaceOnUse">
          <path
            d="M8 0H0V8"
            style={{ stroke: "var(--stage-art-grid-line)" }}
            strokeOpacity="0.14"
            strokeWidth="0.5"
          />
        </pattern>
        <pattern id={majorGridId} width="32" height="32" patternUnits="userSpaceOnUse">
          <path
            d="M32 0H0V32"
            style={{ stroke: "var(--stage-art-grid-line)" }}
            strokeOpacity="0.26"
            strokeWidth="0.6"
          />
        </pattern>
        <pattern id={rulerId} width="32" height="6" patternUnits="userSpaceOnUse">
          <path
            d="M4 0V2.5M12 0V2.5M20 0V4M28 0V2.5"
            style={{ stroke: "var(--stage-art-line)" }}
            strokeOpacity="0.5"
            strokeWidth="0.5"
          />
        </pattern>
        <pattern id={glowsId} width="768" height="96" patternUnits="userSpaceOnUse">
          <rect width="768" height="96" fill={`url(#${glowId})`} />
          <rect width="768" height="96" fill={`url(#${celesteGlowId})`} />
          <rect width="768" height="96" fill={`url(#${violetGlowId})`} />
        </pattern>
        <pattern id={annotationsId} width="768" height="96" patternUnits="userSpaceOnUse">
          <g
            style={{ stroke: "var(--stage-art-line)" }}
            strokeLinecap="round"
            strokeOpacity="0.6"
            strokeWidth="0.7"
          >
            <path d="M180 64H264" strokeDasharray="5 4" />
            <path d="M180 61V67M264 61V67" />
            <path d="M276 10V44" strokeDasharray="4 4" strokeOpacity="0.5" />
            <path d="M273 10H279M273 44H279" strokeOpacity="0.5" />
            <path d="M348 30H428" strokeDasharray="3.5 5" strokeOpacity="0.5" />
            <path d="M348 27V33M428 27V33" strokeOpacity="0.5" />
            <path d="M512 48V80" strokeDasharray="5 3" strokeOpacity="0.45" />
            <path d="M509 48H515M509 80H515" strokeOpacity="0.45" />
            <path d="M590 70H724" strokeDasharray="7 4" strokeOpacity="0.55" />
            <path d="M590 67V73M724 67V73" strokeOpacity="0.55" />
          </g>

          <g
            style={{ stroke: "var(--stage-art-line)" }}
            strokeLinecap="round"
            strokeOpacity="0.55"
            strokeWidth="0.6"
          >
            <g>
              <path d="M34 60L38 64M38 60L34 64" />
            </g>
            <g>
              <path d="M228 26H234M231 23V29" />
            </g>
            <g>
              <path d="M143 51H149M146 48V54" />
            </g>
            <g>
              <path d="M316 16L322 22M322 16L316 22" />
            </g>
            <g>
              <path d="M468 70H476M472 66V74" />
            </g>
            <g>
              <path d="M558 28L564 34M564 28L558 34" />
            </g>
            <g>
              <path d="M742 44H750M746 40V48" />
            </g>
          </g>

          <g style={{ stroke: "var(--stage-art-line)" }} strokeOpacity="0.35" strokeWidth="0.6">
            <circle cx="196" cy="38" r="13" strokeDasharray="3.5 4" />
            <path d="M196 33V43M191 38H201" strokeOpacity="0.6" strokeWidth="0.4" />
            <circle cx="414" cy="64" r="10" strokeDasharray="2.5 3.5" />
            <path d="M414 60V68M410 64H418" strokeOpacity="0.6" strokeWidth="0.4" />
            <circle cx="648" cy="32" r="15" strokeDasharray="4 5" />
            <path d="M648 26V38M642 32H654" strokeOpacity="0.6" strokeWidth="0.4" />
          </g>
        </pattern>
      </defs>

      <rect width="100%" height="96" fill={`url(#${paperId})`} />
      <rect width="100%" height="96" fill={`url(#${glowsId})`} />
      <rect width="100%" height="96" fill={`url(#${minorGridId})`} />
      <rect width="100%" height="96" fill={`url(#${majorGridId})`} />
      <rect width="100%" height="6" fill={`url(#${rulerId})`} />
      <rect width="100%" height="96" fill={`url(#${annotationsId})`} />
    </svg>
  );
}

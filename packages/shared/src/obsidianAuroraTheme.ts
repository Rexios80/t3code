import type { ThemeColors, ThemeDefinition } from "./themePalettes.ts";

export const FORK_DEFAULT_THEME_ID = "obsidian-aurora" as const;

const OBSIDIAN_AURORA_DARK_COLORS: ThemeColors = {
  canvas: "#0b0f19",
  chrome: "#080b13",
  toolbar: "#0b0f19",
  toolbarForeground: "#e6eefc",
  toolbarBorder: "#1a2236",
  toolbarControl: "#131a2b",
  toolbarControlForeground: "#d8e4fb",
  toolbarControlHover: "#1b243b",
  surface: "#101625",
  surfaceRaised: "#151d30",
  surfaceOverlay: "#182138",
  text: "#e6eefc",
  textMuted: "#8e9db8",
  border: "#1c263d",
  input: "#1e2942",
  focus: "#2ef2d0",
  accent: "#2ef2d0",
  accentForeground: "#041a17",
  accentSurface: "#0e2c2f",
  accentSurfaceForeground: "#7ef9e3",
  secondary: "#172036",
  secondaryForeground: "#d8e4fb",
  muted: "#131a2b",
  mutedForeground: "#8796b3",
  placeholder: "#5d6d8a",
  secondaryLabel: "#94a4c2",
  iconMuted: "#7c8ba8",
  error: "#ff5c72",
  errorForeground: "#ff7a8a",
  errorSurface: "#2d121a",
  warning: "#f59e0b",
  warningForeground: "#fbbf24",
  warningSurface: "#2b210d",
  update: "#818cf8",
  updateForeground: "#a5b4fc",
  updateSurface: "#1b1f3b",
  messageSurface: "#142038",
  messageForeground: "#eaf1ff",
  messageAction: "#2ef2d0",
  messageActionForeground: "#041a17",
  messageActionHover: "#52f7da",
  codeBackground: "#080c15",
  codeForeground: "#dbe7ff",
  searchMatchBackground: "#254659",
  searchMatchForeground: "#d9f9f2",
  searchMatchActiveBackground: "#2ef2d0",
  searchMatchActiveForeground: "#041a17",
  sidebar: "#080c14",
  sidebarForeground: "#dce7fc",
  sidebarMutedForeground: "#7d8ca9",
  sidebarControlSurface: "#111828",
  sidebarRowHover: "#111a2c",
  sidebarRowActive: "#152238",
  sidebarRowSelected: "#14283b",
  sidebarBorder: "#172033",
  terminalBackground: "#070a12",
  terminalForeground: "#dbe7ff",
  terminalCursor: "#2ef2d0",
  terminalSelection: "#1c3d59",
  terminalScrollbar: "#25324d",
  terminalScrollbarHover: "#364a70",
};

const OBSIDIAN_AURORA_LIGHT_COLORS: ThemeColors = {
  canvas: "#f6f9fc",
  chrome: "#ebf1f7",
  toolbar: "#f1f5fa",
  toolbarForeground: "#0f172a",
  toolbarBorder: "#d8e2ee",
  toolbarControl: "#e4ecf5",
  toolbarControlForeground: "#1e293b",
  toolbarControlHover: "#d8e4f0",
  surface: "#ffffff",
  surfaceRaised: "#ffffff",
  surfaceOverlay: "#ffffff",
  text: "#0f172a",
  textMuted: "#52627a",
  border: "#d7e2ee",
  input: "#cbd5e1",
  focus: "#0a7c73",
  accent: "#0a7c73",
  accentForeground: "#f0fdfa",
  accentSurface: "#d8f5ef",
  accentSurfaceForeground: "#0f5952",
  secondary: "#e6eef6",
  secondaryForeground: "#1e293b",
  muted: "#e6eef6",
  mutedForeground: "#4f6078",
  placeholder: "#61728a",
  secondaryLabel: "#4d5e78",
  iconMuted: "#64748b",
  error: "#e11d48",
  errorForeground: "#be123c",
  errorSurface: "#fce7ef",
  warning: "#d97706",
  warningForeground: "#b45309",
  warningSurface: "#fef3c7",
  update: "#4f46e5",
  updateForeground: "#4338ca",
  updateSurface: "#e6e8ff",
  messageSurface: "#e4f1f8",
  messageForeground: "#0f172a",
  messageAction: "#0a7c73",
  messageActionForeground: "#f0fdfa",
  messageActionHover: "#086961",
  codeBackground: "#eef4fa",
  codeForeground: "#162235",
  searchMatchBackground: "#c8f2eb",
  searchMatchForeground: "#0f2d2a",
  searchMatchActiveBackground: "#0a7c73",
  searchMatchActiveForeground: "#f0fdfa",
  sidebar: "#edf3f9",
  sidebarForeground: "#162235",
  sidebarMutedForeground: "#5c6d87",
  sidebarControlSurface: "#e2ebf4",
  sidebarRowHover: "#e1ebf5",
  sidebarRowActive: "#d6e6f2",
  sidebarRowSelected: "#d2ece9",
  sidebarBorder: "#d5e0ec",
  terminalBackground: "#f1f6fb",
  terminalForeground: "#162235",
  terminalCursor: "#0a7c73",
  terminalSelection: "#bfe6e1",
  terminalScrollbar: "#c2d0e0",
  terminalScrollbarHover: "#9eb2c9",
};

const OBSIDIAN_AURORA_CSS = `@keyframes aurora-border-rotate {
  from {
    transform: translate(-50%, -50%) rotate(0deg);
  }
  to {
    transform: translate(-50%, -50%) rotate(360deg);
  }
}

@keyframes aurora-sidebar-glide {
  from {
    transform: translate3d(-360px, 0, 0);
  }
  to {
    transform: translate3d(0px, 0, 0);
  }
}

@keyframes aurora-stars-twinkle-a {
  from {
    opacity: 0.24;
  }
  to {
    opacity: 0.94;
  }
}

@keyframes aurora-stars-twinkle-b {
  from {
    opacity: 0.92;
  }
  to {
    opacity: 0.22;
  }
}

@keyframes aurora-bubble-scroll-dark {
  0%, 18% {
    background-color: #10424e;
    border-color: rgba(46, 242, 208, 0.32);
  }
  52% {
    background-color: #12304c;
    border-color: rgba(56, 189, 248, 0.22);
  }
  88%, 100% {
    background-color: #14213b;
    border-color: rgba(129, 140, 248, 0.14);
  }
}

@keyframes aurora-bubble-scroll-light {
  0%, 18% {
    background-color: #d0f2ec;
    border-color: rgba(10, 124, 115, 0.28);
  }
  52% {
    background-color: #dcecf8;
    border-color: rgba(14, 165, 233, 0.2);
  }
  88%, 100% {
    background-color: #e8eef6;
    border-color: rgba(99, 102, 241, 0.14);
  }
}

.dark [data-chat-column] {
  position: relative !important;
  isolation: isolate !important;
  overflow: clip !important;
  background-color: #0b0f19 !important;
  background-image:
    url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='640' height='860' viewBox='0 0 640 860' fill='none'%3E%3Ccircle cx='44' cy='24' r='0.7' fill='%23e8f5ff' fill-opacity='0.52'/%3E%3Ccircle cx='122' cy='52' r='0.6' fill='%23d6e9ff' fill-opacity='0.42'/%3E%3Ccircle cx='212' cy='18' r='0.65' fill='%23c6fff4' fill-opacity='0.5'/%3E%3Ccircle cx='294' cy='72' r='0.7' fill='%23e8f5ff' fill-opacity='0.48'/%3E%3Ccircle cx='378' cy='30' r='0.6' fill='%23ddd6fe' fill-opacity='0.44'/%3E%3Ccircle cx='468' cy='62' r='0.75' fill='%23e8f5ff' fill-opacity='0.5'/%3E%3Ccircle cx='556' cy='22' r='0.65' fill='%23c6fff4' fill-opacity='0.48'/%3E%3Ccircle cx='618' cy='84' r='0.6' fill='%23e8f5ff' fill-opacity='0.4'/%3E%3Ccircle cx='86' cy='154' r='0.65' fill='%23e8f5ff' fill-opacity='0.42'/%3E%3Ccircle cx='254' cy='168' r='0.6' fill='%23c6fff4' fill-opacity='0.38'/%3E%3Ccircle cx='430' cy='156' r='0.65' fill='%23e8f5ff' fill-opacity='0.4'/%3E%3Ccircle cx='584' cy='178' r='0.55' fill='%23ddd6fe' fill-opacity='0.36'/%3E%3Ccircle cx='104' cy='322' r='0.6' fill='%23e8f5ff' fill-opacity='0.32'/%3E%3Ccircle cx='314' cy='356' r='0.55' fill='%23c6fff4' fill-opacity='0.3'/%3E%3Ccircle cx='502' cy='318' r='0.6' fill='%23e8f5ff' fill-opacity='0.3'/%3E%3Ccircle cx='196' cy='474' r='0.55' fill='%23ddd6fe' fill-opacity='0.24'/%3E%3Ccircle cx='448' cy='488' r='0.55' fill='%23e8f5ff' fill-opacity='0.24'/%3E%3Ccircle cx='136' cy='636' r='0.5' fill='%23e8f5ff' fill-opacity='0.18'/%3E%3Ccircle cx='372' cy='692' r='0.55' fill='%23c6fff4' fill-opacity='0.18'/%3E%3Ccircle cx='544' cy='784' r='0.45' fill='%23e8f5ff' fill-opacity='0.14'/%3E%3C/svg%3E"),
    radial-gradient(58% 44% at 14% 0% in oklab, rgba(46, 242, 208, 0.13) 0%, rgba(56, 189, 248, 0.05) 38%, transparent 72%),
    radial-gradient(54% 42% at 82% 4% in oklab, rgba(129, 140, 248, 0.13) 0%, rgba(192, 132, 252, 0.045) 38%, transparent 72%),
    radial-gradient(48% 36% at 48% 0% in oklab, rgba(56, 189, 248, 0.085) 0%, transparent 70%) !important;
  background-size: 640px 860px, 100% 100%, 100% 100%, 100% 100% !important;
  background-repeat: repeat-x, no-repeat, no-repeat, no-repeat !important;
  background-position: 0px 0px, 0% 0%, 100% 0%, 50% 0% !important;
}

.dark [data-chat-column]::before,
.dark [data-chat-column]::after {
  content: "";
  position: absolute;
  inset: 0 0 auto 0;
  height: 680px;
  pointer-events: none;
  z-index: -1;
  background-size: 640px 680px;
  background-repeat: repeat-x;
  background-position: 0px 0px;
  will-change: opacity;
}

.dark [data-chat-column]::before {
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='640' height='680' viewBox='0 0 640 680' fill='none'%3E%3Ccircle cx='22' cy='16' r='0.95' fill='%23e8f5ff' fill-opacity='0.9'/%3E%3Ccircle cx='88' cy='12' r='0.8' fill='%23c6fff4' fill-opacity='0.86'/%3E%3Ccircle cx='156' cy='32' r='1.05' fill='%23f0f9ff' fill-opacity='0.94'/%3E%3Ccircle cx='248' cy='62' r='0.85' fill='%23b8fff0' fill-opacity='0.86'/%3E%3Ccircle cx='318' cy='94' r='0.95' fill='%23f0f9ff' fill-opacity='0.9'/%3E%3Ccircle cx='412' cy='18' r='0.85' fill='%23c6fff4' fill-opacity='0.88'/%3E%3Ccircle cx='498' cy='104' r='0.75' fill='%23ddd6fe' fill-opacity='0.78'/%3E%3Ccircle cx='578' cy='58' r='0.85' fill='%23b8fff0' fill-opacity='0.84'/%3E%3Ccircle cx='36' cy='148' r='0.75' fill='%23c6fff4' fill-opacity='0.74'/%3E%3Ccircle cx='172' cy='194' r='0.65' fill='%23ddd6fe' fill-opacity='0.68'/%3E%3Ccircle cx='358' cy='182' r='0.8' fill='%23b8fff0' fill-opacity='0.76'/%3E%3Ccircle cx='524' cy='218' r='0.75' fill='%23e8f5ff' fill-opacity='0.72'/%3E%3Ccircle cx='62' cy='294' r='0.7' fill='%23e8f5ff' fill-opacity='0.6'/%3E%3Ccircle cx='208' cy='282' r='0.8' fill='%23f0f9ff' fill-opacity='0.64'/%3E%3Ccircle cx='416' cy='392' r='0.65' fill='%23b8fff0' fill-opacity='0.54'/%3E%3Ccircle cx='574' cy='356' r='0.6' fill='%23ddd6fe' fill-opacity='0.5'/%3E%3Ccircle cx='92' cy='452' r='0.6' fill='%23e8f5ff' fill-opacity='0.44'/%3E%3Ccircle cx='334' cy='464' r='0.55' fill='%23e8f5ff' fill-opacity='0.42'/%3E%3Ccircle cx='234' cy='616' r='0.55' fill='%23c6fff4' fill-opacity='0.34'/%3E%3Ccircle cx='496' cy='642' r='0.5' fill='%23e8f5ff' fill-opacity='0.3'/%3E%3Cpath d='M193.5 48H198.5M196 45.5V50.5' stroke='%239efcf0' stroke-opacity='0.85' stroke-linecap='round' stroke-width='0.75'/%3E%3Cpath d='M589.9 88H594.1M592 85.9V90.1' stroke='%239efcf0' stroke-opacity='0.76' stroke-linecap='round' stroke-width='0.75'/%3E%3C/svg%3E");
  animation: aurora-stars-twinkle-a 8s steps(16, end) infinite alternate;
}

.dark [data-chat-column]::after {
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='640' height='680' viewBox='0 0 640 680' fill='none'%3E%3Ccircle cx='58' cy='46' r='0.75' fill='%23d6e9ff' fill-opacity='0.8'/%3E%3Ccircle cx='184' cy='112' r='0.75' fill='%23ddd6fe' fill-opacity='0.78'/%3E%3Ccircle cx='282' cy='14' r='0.7' fill='%23e8f5ff' fill-opacity='0.82'/%3E%3Ccircle cx='346' cy='38' r='0.65' fill='%23ddd6fe' fill-opacity='0.74'/%3E%3Ccircle cx='478' cy='28' r='1' fill='%23f0f9ff' fill-opacity='0.94'/%3E%3Ccircle cx='544' cy='16' r='0.8' fill='%23e8f5ff' fill-opacity='0.86'/%3E%3Ccircle cx='614' cy='28' r='0.7' fill='%23e8f5ff' fill-opacity='0.78'/%3E%3Ccircle cx='112' cy='178' r='0.85' fill='%23e8f5ff' fill-opacity='0.78'/%3E%3Ccircle cx='234' cy='152' r='0.85' fill='%23f0f9ff' fill-opacity='0.82'/%3E%3Ccircle cx='298' cy='214' r='0.65' fill='%23e8f5ff' fill-opacity='0.68'/%3E%3Ccircle cx='486' cy='228' r='0.8' fill='%23ddd6fe' fill-opacity='0.74'/%3E%3Ccircle cx='622' cy='146' r='0.75' fill='%23c6fff4' fill-opacity='0.76'/%3E%3Ccircle cx='144' cy='342' r='0.65' fill='%23c6fff4' fill-opacity='0.58'/%3E%3Ccircle cx='272' cy='378' r='0.6' fill='%23ddd6fe' fill-opacity='0.52'/%3E%3Ccircle cx='344' cy='308' r='0.75' fill='%23e8f5ff' fill-opacity='0.62'/%3E%3Ccircle cx='484' cy='302' r='0.75' fill='%23e8f5ff' fill-opacity='0.62'/%3E%3Ccircle cx='608' cy='286' r='0.65' fill='%23e8f5ff' fill-opacity='0.56'/%3E%3Ccircle cx='466' cy='494' r='0.65' fill='%23ddd6fe' fill-opacity='0.44'/%3E%3Ccircle cx='582' cy='452' r='0.55' fill='%23e8f5ff' fill-opacity='0.42'/%3E%3Ccircle cx='74' cy='588' r='0.55' fill='%23e8f5ff' fill-opacity='0.34'/%3E%3Ccircle cx='394' cy='584' r='0.5' fill='%23ddd6fe' fill-opacity='0.32'/%3E%3Cpath d='M455.7 114H460.3M458 111.7V116.3' stroke='%23c7d2fe' stroke-opacity='0.82' stroke-linecap='round' stroke-width='0.75'/%3E%3Cpath d='M134.1 92H137.9M136 90.1V93.9' stroke='%239efcf0' stroke-opacity='0.72' stroke-linecap='round' stroke-width='0.75'/%3E%3C/svg%3E");
  animation: aurora-stars-twinkle-b 11.2s steps(16, end) infinite alternate;
}

:root:not(.dark) [data-chat-column] {
  position: relative !important;
  isolation: isolate !important;
  background-color: #f6f9fc !important;
  background-image:
    radial-gradient(58% 44% at 14% 0% in oklab, rgba(10, 124, 115, 0.09) 0%, transparent 70%),
    radial-gradient(54% 42% at 82% 4% in oklab, rgba(99, 102, 241, 0.08) 0%, transparent 70%),
    radial-gradient(48% 36% at 48% 0% in oklab, rgba(14, 165, 233, 0.06) 0%, transparent 70%) !important;
  background-repeat: no-repeat !important;
}

[data-chat-column] [data-chat-header],
[data-chat-column] [data-workspace-area="conversation"] {
  background-color: transparent !important;
  background-image: none !important;
}

.dark [data-slot="sidebar-inner"] {
  position: relative !important;
  isolation: isolate !important;
  overflow: clip !important;
  background-image:
    url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='320' height='110' viewBox='0 0 320 110' fill='none'%3E%3Ccircle cx='20' cy='15' r='0.7' fill='%23e8f7ff' fill-opacity='0.68'/%3E%3Ccircle cx='62' cy='27' r='0.55' fill='%23e8f7ff' fill-opacity='0.42'/%3E%3Ccircle cx='104' cy='12' r='0.75' fill='%23c6fff4' fill-opacity='0.76'/%3E%3Ccircle cx='148' cy='23' r='0.5' fill='%23e8f7ff' fill-opacity='0.46'/%3E%3Ccircle cx='192' cy='14' r='0.65' fill='%23e8f7ff' fill-opacity='0.64'/%3E%3Ccircle cx='238' cy='25' r='0.55' fill='%23ddd6fe' fill-opacity='0.44'/%3E%3Ccircle cx='278' cy='15' r='0.6' fill='%23e8f7ff' fill-opacity='0.56'/%3E%3Ccircle cx='84' cy='42' r='0.45' fill='%23e8f7ff' fill-opacity='0.32'/%3E%3Ccircle cx='214' cy='38' r='0.45' fill='%23e8f7ff' fill-opacity='0.32'/%3E%3Cpath d='M130 16H134M132 14V18' stroke='%239efcf0' stroke-opacity='0.62' stroke-linecap='round' stroke-width='0.75'/%3E%3C/svg%3E"),
    radial-gradient(240px 160px at 14% 0px in oklab, rgba(46, 242, 208, 0.14) 0%, rgba(56, 189, 248, 0.065) 35%, rgba(56, 189, 248, 0.015) 68%, transparent 98%),
    radial-gradient(245px 165px at 72% 6px in oklab, rgba(129, 140, 248, 0.15) 0%, rgba(192, 132, 252, 0.065) 36%, rgba(129, 140, 248, 0.015) 68%, transparent 98%) !important;
  background-size: 320px 110px, 100% 220px, 100% 220px !important;
  background-repeat: repeat-x, no-repeat, no-repeat !important;
  background-position: 0px 0px, 0px 0px, 0px 0px !important;
}

.dark [data-slot="sidebar-inner"]::before {
  content: "";
  position: absolute;
  top: 0;
  left: 0;
  width: 720px;
  height: 175px;
  pointer-events: none;
  z-index: -1;
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='720' height='175' viewBox='0 0 720 175' fill='none'%3E%3Cdefs%3E%3ClinearGradient id='g1' x1='0' y1='0' x2='360' y2='0' gradientUnits='userSpaceOnUse' spreadMethod='repeat'%3E%3Cstop offset='0' stop-color='%232ef2d0'/%3E%3Cstop offset='0.28' stop-color='%2338bdf8'/%3E%3Cstop offset='0.56' stop-color='%23818cf8'/%3E%3Cstop offset='0.8' stop-color='%23e879f9'/%3E%3Cstop offset='1' stop-color='%232ef2d0'/%3E%3C/linearGradient%3E%3ClinearGradient id='g2' x1='0' y1='0' x2='360' y2='0' gradientUnits='userSpaceOnUse' spreadMethod='repeat'%3E%3Cstop offset='0' stop-color='%23818cf8'/%3E%3Cstop offset='0.3' stop-color='%23e879f9'/%3E%3Cstop offset='0.62' stop-color='%232ef2d0'/%3E%3Cstop offset='0.85' stop-color='%2338bdf8'/%3E%3Cstop offset='1' stop-color='%23818cf8'/%3E%3C/linearGradient%3E%3ClinearGradient id='vf' x1='0' y1='0' x2='0' y2='175' gradientUnits='userSpaceOnUse'%3E%3Cstop offset='0' stop-color='%23fff' stop-opacity='0.92'/%3E%3Cstop offset='0.5' stop-color='%23fff' stop-opacity='0.95'/%3E%3Cstop offset='0.78' stop-color='%23fff' stop-opacity='0.26'/%3E%3Cstop offset='0.98' stop-color='%23000'/%3E%3C/linearGradient%3E%3Cmask id='m' maskUnits='userSpaceOnUse' x='0' y='0' width='720' height='175'%3E%3Crect width='720' height='175' fill='url(%23vf)'/%3E%3C/mask%3E%3Cfilter id='b1' filterUnits='userSpaceOnUse' x='-160' y='-60' width='1040' height='295'%3E%3CfeGaussianBlur stdDeviation='18'/%3E%3C/filter%3E%3Cfilter id='b2' filterUnits='userSpaceOnUse' x='-160' y='-60' width='1040' height='295'%3E%3CfeGaussianBlur stdDeviation='6'/%3E%3C/filter%3E%3Cfilter id='b3' filterUnits='userSpaceOnUse' x='-160' y='-60' width='1040' height='295'%3E%3CfeGaussianBlur stdDeviation='1.4'/%3E%3C/filter%3E%3C/defs%3E%3Cg mask='url(%23m)' stroke-linecap='round'%3E%3Cpath d='M-180 24 C-90 24 -90 50 0 50 C90 50 90 24 180 24 C270 24 270 50 360 50 C450 50 450 24 540 24 C630 24 630 50 720 50 C810 50 810 24 900 24' stroke='url(%23g2)' stroke-width='28' stroke-opacity='0.22' filter='url(%23b1)'/%3E%3Cpath d='M-180 66 C-90 66 -90 36 0 36 C90 36 90 66 180 66 C270 66 270 36 360 36 C450 36 450 66 540 66 C630 66 630 36 720 36 C810 36 810 66 900 66' stroke='url(%23g1)' stroke-width='26' stroke-opacity='0.34' filter='url(%23b1)'/%3E%3Cpath d='M-180 66 C-90 66 -90 36 0 36 C90 36 90 66 180 66 C270 66 270 36 360 36 C450 36 450 66 540 66 C630 66 630 36 720 36 C810 36 810 66 900 66' stroke='url(%23g1)' stroke-width='7' stroke-opacity='0.34' filter='url(%23b2)'/%3E%3Cpath d='M-180 66 C-90 66 -90 36 0 36 C90 36 90 66 180 66 C270 66 270 36 360 36 C450 36 450 66 540 66 C630 66 630 36 720 36 C810 36 810 66 900 66' stroke='url(%23g1)' stroke-width='1.8' stroke-opacity='0.52' filter='url(%23b3)'/%3E%3C/g%3E%3C/svg%3E");
  background-size: 720px 175px;
  background-repeat: no-repeat;
  will-change: transform;
  animation: aurora-sidebar-glide 72s steps(360, end) infinite;
}

:root:not(.dark) [data-slot="sidebar-inner"] {
  position: relative !important;
  isolation: isolate !important;
  overflow: clip !important;
  background-image:
    radial-gradient(230px 155px at 14% 0px in oklab, rgba(10, 124, 115, 0.1) 0%, rgba(14, 165, 233, 0.04) 45%, transparent 98%),
    radial-gradient(235px 160px at 68% 8px in oklab, rgba(99, 102, 241, 0.08) 0%, rgba(168, 85, 247, 0.03) 45%, transparent 98%) !important;
  background-size: 100% 210px, 100% 210px !important;
  background-repeat: no-repeat, no-repeat !important;
  background-position: 0px 0px, 0px 0px !important;
}

:root:not(.dark) [data-slot="sidebar-inner"]::before {
  content: "";
  position: absolute;
  top: 0;
  left: 0;
  width: 720px;
  height: 175px;
  pointer-events: none;
  z-index: -1;
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='720' height='175' viewBox='0 0 720 175' fill='none'%3E%3Cdefs%3E%3ClinearGradient id='g1' x1='0' y1='0' x2='360' y2='0' gradientUnits='userSpaceOnUse' spreadMethod='repeat'%3E%3Cstop offset='0' stop-color='%230a7c73'/%3E%3Cstop offset='0.3' stop-color='%230ea5e9'/%3E%3Cstop offset='0.62' stop-color='%237c3aed'/%3E%3Cstop offset='0.85' stop-color='%23db2777'/%3E%3Cstop offset='1' stop-color='%230a7c73'/%3E%3C/linearGradient%3E%3ClinearGradient id='vf' x1='0' y1='0' x2='0' y2='175' gradientUnits='userSpaceOnUse'%3E%3Cstop offset='0' stop-color='%23fff' stop-opacity='0.88'/%3E%3Cstop offset='0.5' stop-color='%23fff' stop-opacity='0.92'/%3E%3Cstop offset='0.78' stop-color='%23fff' stop-opacity='0.26'/%3E%3Cstop offset='0.98' stop-color='%23000'/%3E%3C/linearGradient%3E%3Cmask id='m' maskUnits='userSpaceOnUse' x='0' y='0' width='720' height='175'%3E%3Crect width='720' height='175' fill='url(%23vf)'/%3E%3C/mask%3E%3Cfilter id='b1' filterUnits='userSpaceOnUse' x='-160' y='-60' width='1040' height='295'%3E%3CfeGaussianBlur stdDeviation='16'/%3E%3C/filter%3E%3Cfilter id='b2' filterUnits='userSpaceOnUse' x='-160' y='-60' width='1040' height='295'%3E%3CfeGaussianBlur stdDeviation='5'/%3E%3C/filter%3E%3C/defs%3E%3Cg mask='url(%23m)' stroke='url(%23g1)' stroke-linecap='round'%3E%3Cpath d='M-180 66 C-90 66 -90 36 0 36 C90 36 90 66 180 66 C270 66 270 36 360 36 C450 36 450 66 540 66 C630 66 630 36 720 36 C810 36 810 66 900 66' stroke-width='22' stroke-opacity='0.24' filter='url(%23b1)'/%3E%3Cpath d='M-180 66 C-90 66 -90 36 0 36 C90 36 90 66 180 66 C270 66 270 36 360 36 C450 36 450 66 540 66 C630 66 630 36 720 36 C810 36 810 66 900 66' stroke-width='6' stroke-opacity='0.22' filter='url(%23b2)'/%3E%3Cpath d='M-180 66 C-90 66 -90 36 0 36 C90 36 90 66 180 66 C270 66 270 36 360 36 C450 36 450 66 540 66 C630 66 630 36 720 36 C810 36 810 66 900 66' stroke-width='1.5' stroke-opacity='0.38'/%3E%3C/g%3E%3C/svg%3E");
  background-size: 720px 175px;
  background-repeat: no-repeat;
  will-change: transform;
  animation: aurora-sidebar-glide 72s steps(360, end) infinite;
}

[data-slot="composer-shell"]:has([data-chat-composer-main-surface])::before,
[data-slot="composer-host"]:has([data-chat-composer-main-surface])::before,
[data-slot="composer-context-strip"] {
  -webkit-backdrop-filter: none !important;
  backdrop-filter: none !important;
}

.dark [data-slot="composer-context-strip"] {
  background: rgba(11, 15, 25, 0.92) !important;
}

:root:not(.dark) [data-slot="composer-context-strip"] {
  background: rgba(246, 249, 252, 0.92) !important;
}

.dark [data-slot="composer-host"] {
  box-shadow:
    0 10px 28px -12px rgba(0, 0, 0, 0.72),
    0 0 0 1px rgba(46, 242, 208, 0),
    0 12px 34px -10px rgba(46, 242, 208, 0),
    0 0 26px -8px rgba(129, 140, 248, 0) !important;
  transition: box-shadow 420ms cubic-bezier(0.22, 1, 0.36, 1) !important;
}

.dark [data-slot="composer-host"]:focus-within {
  box-shadow:
    0 14px 36px -10px rgba(0, 0, 0, 0.8),
    0 0 0 1px rgba(46, 242, 208, 0.26),
    0 12px 34px -10px rgba(46, 242, 208, 0.26),
    0 0 26px -8px rgba(129, 140, 248, 0.24) !important;
}

.dark [data-slot="composer-host"]:has([data-chat-composer-main-surface]:not(.ultrathink-frame))::after {
  display: none !important;
}

.dark [data-slot="composer-host"]:not(:has([data-chat-composer-main-surface]))::after {
  border: 0 !important;
  padding: 1.5px !important;
  opacity: 0.54;
  background-image: conic-gradient(
    rgba(46, 242, 208, 0.96),
    rgba(56, 189, 248, 0.52),
    rgba(129, 140, 248, 0.96),
    rgba(192, 132, 252, 0.62),
    rgba(46, 242, 208, 0.96)
  ) !important;
  -webkit-mask-image: linear-gradient(#fff 0 0), linear-gradient(#fff 0 0) !important;
  -webkit-mask-clip: content-box, border-box !important;
  -webkit-mask-composite: xor !important;
  mask-image: linear-gradient(#fff 0 0), linear-gradient(#fff 0 0) !important;
  mask-clip: content-box, border-box !important;
  mask-composite: exclude !important;
  transition: opacity 420ms cubic-bezier(0.22, 1, 0.36, 1) !important;
}

.dark [data-slot="composer-host"]:not(:has([data-chat-composer-main-surface])):focus-within::after {
  opacity: 1;
}

.dark [data-chat-composer-main-surface="true"]:not(.ultrathink-frame) {
  position: relative !important;
  isolation: isolate !important;
  overflow: clip !important;
  padding: 1.5px !important;
  border-radius: 1rem !important;
}

.dark [data-chat-composer-main-surface="true"]:not(.ultrathink-frame)::after {
  display: none !important;
}

.dark [data-chat-composer-main-surface="true"]:not(.ultrathink-frame)::before {
  content: "" !important;
  position: absolute !important;
  left: 50% !important;
  top: 50% !important;
  width: max(135%, 520px) !important;
  aspect-ratio: 1 !important;
  z-index: -1 !important;
  pointer-events: none !important;
  background-image: conic-gradient(
    rgba(46, 242, 208, 0.96),
    rgba(56, 189, 248, 0.52),
    rgba(129, 140, 248, 0.96),
    rgba(192, 132, 252, 0.62),
    rgba(46, 242, 208, 0.96)
  ) !important;
  transform: translate(-50%, -50%) rotate(0deg);
  opacity: 0.54;
  transition: opacity 420ms cubic-bezier(0.22, 1, 0.36, 1) !important;
}

.dark [data-chat-composer-main-surface="true"]:not(.ultrathink-frame):focus-within::before {
  opacity: 1;
  will-change: transform;
  animation: aurora-border-rotate 24s steps(480, end) infinite !important;
}

:root:not(.dark) [data-slot="composer-host"] {
  box-shadow:
    0 8px 24px -12px rgba(15, 23, 42, 0.1),
    0 0 0 1px rgba(10, 124, 115, 0),
    0 10px 28px -10px rgba(10, 124, 115, 0),
    0 0 22px -8px rgba(99, 102, 241, 0) !important;
  transition: box-shadow 420ms cubic-bezier(0.22, 1, 0.36, 1) !important;
}

:root:not(.dark) [data-slot="composer-host"]:focus-within {
  box-shadow:
    0 12px 30px -10px rgba(15, 23, 42, 0.14),
    0 0 0 1px rgba(10, 124, 115, 0.2),
    0 10px 28px -10px rgba(10, 124, 115, 0.18),
    0 0 22px -8px rgba(99, 102, 241, 0.16) !important;
}

:root:not(.dark) [data-slot="composer-host"]:has([data-chat-composer-main-surface]:not(.ultrathink-frame))::after {
  display: none !important;
}

:root:not(.dark) [data-slot="composer-host"]:not(:has([data-chat-composer-main-surface]))::after {
  border: 0 !important;
  padding: 1.5px !important;
  opacity: 0.48;
  background-image: conic-gradient(
    rgba(10, 124, 115, 0.88),
    rgba(14, 165, 233, 0.44),
    rgba(99, 102, 241, 0.88),
    rgba(10, 124, 115, 0.88)
  ) !important;
  -webkit-mask-image: linear-gradient(#fff 0 0), linear-gradient(#fff 0 0) !important;
  -webkit-mask-clip: content-box, border-box !important;
  -webkit-mask-composite: xor !important;
  mask-image: linear-gradient(#fff 0 0), linear-gradient(#fff 0 0) !important;
  mask-clip: content-box, border-box !important;
  mask-composite: exclude !important;
  transition: opacity 420ms cubic-bezier(0.22, 1, 0.36, 1) !important;
}

:root:not(.dark) [data-slot="composer-host"]:not(:has([data-chat-composer-main-surface])):focus-within::after {
  opacity: 1;
}

:root:not(.dark) [data-chat-composer-main-surface="true"]:not(.ultrathink-frame) {
  position: relative !important;
  isolation: isolate !important;
  overflow: clip !important;
  padding: 1.5px !important;
  border-radius: 1rem !important;
}

:root:not(.dark) [data-chat-composer-main-surface="true"]:not(.ultrathink-frame)::after {
  display: none !important;
}

:root:not(.dark) [data-chat-composer-main-surface="true"]:not(.ultrathink-frame)::before {
  content: "" !important;
  position: absolute !important;
  left: 50% !important;
  top: 50% !important;
  width: max(135%, 520px) !important;
  aspect-ratio: 1 !important;
  z-index: -1 !important;
  pointer-events: none !important;
  background-image: conic-gradient(
    rgba(10, 124, 115, 0.88),
    rgba(14, 165, 233, 0.44),
    rgba(99, 102, 241, 0.88),
    rgba(10, 124, 115, 0.88)
  ) !important;
  transform: translate(-50%, -50%) rotate(0deg);
  opacity: 0.48;
  transition: opacity 420ms cubic-bezier(0.22, 1, 0.36, 1) !important;
}

:root:not(.dark) [data-chat-composer-main-surface="true"]:not(.ultrathink-frame):focus-within::before {
  opacity: 1;
  will-change: transform;
  animation: aurora-border-rotate 24s steps(480, end) infinite !important;
}

@layer components {
  .dark [data-chat-composer-main-surface="true"]:not(.ultrathink-frame) [data-chat-composer-surface="true"] {
    position: relative;
    z-index: 1;
    background-color: #151d30;
    border-radius: calc(1rem - 1.5px);
  }

  :root:not(.dark) [data-chat-composer-main-surface="true"]:not(.ultrathink-frame) [data-chat-composer-surface="true"] {
    position: relative;
    z-index: 1;
    background-color: #ffffff;
    border-radius: calc(1rem - 1.5px);
  }
}

.dark [data-user-message-bubble] {
  border-width: 1px;
  border-style: solid;
  border-color: rgba(56, 189, 248, 0.22);
  background-color: #12304c;
  background-image: linear-gradient(135deg, rgba(255, 255, 255, 0.05) 0%, rgba(255, 255, 255, 0) 60%);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.05);
}

:root:not(.dark) [data-user-message-bubble] {
  border-width: 1px;
  border-style: solid;
  border-color: rgba(14, 165, 233, 0.2);
  background-color: #dcecf8;
  background-image: linear-gradient(135deg, rgba(255, 255, 255, 0.42) 0%, rgba(255, 255, 255, 0) 60%);
}

@supports (animation-timeline: view()) {
  .dark [data-user-message-bubble] {
    animation-name: aurora-bubble-scroll-dark;
    animation-duration: 1ms;
    animation-timing-function: linear;
    animation-fill-mode: both;
    animation-timeline: view();
    animation-range-start: entry 0%;
    animation-range-end: exit 100%;
  }

  :root:not(.dark) [data-user-message-bubble] {
    animation-name: aurora-bubble-scroll-light;
    animation-duration: 1ms;
    animation-timing-function: linear;
    animation-fill-mode: both;
    animation-timeline: view();
    animation-range-start: entry 0%;
    animation-range-end: exit 100%;
  }
}

.dark .chat-markdown-codeblock {
  border: 1px solid #1c2742 !important;
  background-image: linear-gradient(
    90deg,
    transparent 0%,
    rgba(46, 242, 208, 0.2) 30%,
    rgba(129, 140, 248, 0.22) 65%,
    transparent 100%
  ) !important;
  background-size: 100% 1px !important;
  background-position: 0% 0% !important;
  background-repeat: no-repeat !important;
}

.dark input[type="checkbox"] {
  accent-color: #2ef2d0;
}

:root:not(.dark) input[type="checkbox"] {
  accent-color: #0a7c73;
}

[data-thread-item] {
  transition: background-color 180ms ease !important;
}

.dark [data-slot="dialog-popup"],
.dark [data-slot="popover-popup"],
.dark [data-slot="menu-popup"] {
  border-color: rgba(129, 140, 248, 0.2) !important;
  box-shadow:
    0 18px 44px -12px rgba(0, 0, 0, 0.74),
    0 0 0 1px rgba(46, 242, 208, 0.08) !important;
}

svg.lucide {
  stroke-width: 1.75;
}

@media (prefers-reduced-motion: reduce) {
  [data-slot="sidebar-inner"]::before,
  [data-chat-column]::before,
  [data-chat-column]::after,
  [data-chat-composer-main-surface="true"]::before,
  [data-user-message-bubble] {
    animation: none !important;
  }
  [data-slot="composer-host"],
  [data-slot="composer-host"]::after,
  [data-chat-composer-main-surface="true"]::before,
  [data-thread-item] {
    transition: none !important;
  }
}
`;

export const OBSIDIAN_AURORA_THEME: ThemeDefinition = {
  id: FORK_DEFAULT_THEME_ID,
  label: "Obsidian Aurora",
  appearance: "dark",
  colors: OBSIDIAN_AURORA_DARK_COLORS,
  variants: {
    light: OBSIDIAN_AURORA_LIGHT_COLORS,
  },
  css: OBSIDIAN_AURORA_CSS,
};

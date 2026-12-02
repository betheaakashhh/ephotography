// One icon family everywhere: VS Code codicons (react-icons/vsc) plus a few
// custom glyphs drawn on the same 16px grid / 1px stroke so they sit in line.
export {
  VscAccount, VscAdd, VscArrowDown, VscArrowSwap, VscArrowUp, VscBell, VscBellDot, VscCalendar, VscCheck,
  VscChevronDown, VscChevronRight, VscChip, VscChromeClose, VscChromeMaximize, VscChromeMinimize, VscChromeRestore,
  VscCircleFilled, VscCircleLarge, VscCircleSlash, VscClearAll, VscClose, VscCloud, VscCloudDownload, VscCloudUpload,
  VscCollapseAll, VscColorMode, VscCommentDiscussion, VscCopy, VscDashboard, VscDatabase, VscDebugPause,
  VscDebugRestart, VscDebugStart, VscDebugStop, VscDesktopDownload, VscDiscard, VscEdit, VscEllipsis, VscError,
  VscExport, VscEye, VscFileMedia, VscFilePdf, VscFiles, VscFilter, VscFolder, VscFolderLibrary, VscFolderOpened,
  VscGear, VscGithub, VscGlobe, VscHistory, VscHome, VscInfo, VscKebabVertical, VscKey, VscLayers, VscLayoutPanel,
  VscLayoutPanelOff, VscLayoutSidebarLeft, VscLayoutSidebarLeftOff, VscLibrary, VscLightbulb, VscLink, VscLinkExternal,
  VscListFlat, VscListUnordered, VscLoading, VscLock, VscMirror, VscMove, VscNewFolder, VscNote, VscOutput, VscPackage,
  VscPassFilled, VscPerson, VscPin, VscPinned, VscPlay, VscPreview, VscPulse, VscQuestion, VscRedo, VscRefresh, VscRemove,
  VscReplace, VscReport, VscRocket, VscRootFolder, VscRunAll, VscSave, VscScreenFull, VscSearch, VscServerProcess,
  VscSettings, VscSettingsGear, VscShield, VscSignOut, VscSparkle, VscSplitHorizontal, VscSymbolColor, VscSymbolRuler, VscSync,
  VscTag, VscTarget, VscTools, VscTrash, VscVm, VscWand, VscWarning, VscZoomIn, VscZoomOut,
} from 'react-icons/vsc';

const S = ({ children, size = '1em', ...p }) => (
  <svg viewBox="0 0 16 16" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false" {...p}>
    {children}
  </svg>
);

export const IcPrint = (p) => (
  <S {...p}>
    <path d="M4.5 6V1.5h7V6" />
    <rect x="1.5" y="6" width="13" height="6" rx="1" />
    <path d="M4.5 10h7v4.5h-7z" />
    <circle cx="12" cy="8" r=".5" fill="currentColor" stroke="none" />
  </S>
);
export const IcCrop = (p) => (
  <S {...p}>
    <path d="M4 1v11h11" />
    <path d="M1 4h11v11" />
  </S>
);
export const IcBrush = (p) => (
  <S {...p}>
    <path d="M14.5 1.5 7.4 8.6" />
    <path d="M7.4 8.6c-1-1-2.7-1-3.6 0-1 1-.6 2.3-1.3 3.4-.4.7-1 1-1 1.5 0 .7 1.6 1.2 3.4.9 1.3-.2 2.4-.8 3-1.6.9-1.2.8-2.9-.5-4.2Z" />
  </S>
);
export const IcEraser = (p) => (
  <S {...p}>
    <path d="m6.5 14.5-4-4a1.4 1.4 0 0 1 0-2l6-6a1.4 1.4 0 0 1 2 0l3 3a1.4 1.4 0 0 1 0 2l-6 7" />
    <path d="M5 6.5 10.5 12" />
    <path d="M6.5 14.5h8" />
  </S>
);
export const IcKeyboard = (p) => (
  <S {...p}>
    <rect x="1" y="3.5" width="14" height="9" rx="1.2" />
    <path d="M3.5 6h1M6 6h1M8.5 6h1M11 6h1.5M3.5 8h1.5M6.5 8h1M9 8h1M11.5 8h1M5 10.5h6" />
  </S>
);
export const IcGrid = (p) => (
  <S {...p}>
    <rect x="1.5" y="1.5" width="5" height="5" rx=".6" />
    <rect x="9.5" y="1.5" width="5" height="5" rx=".6" />
    <rect x="1.5" y="9.5" width="5" height="5" rx=".6" />
    <rect x="9.5" y="9.5" width="5" height="5" rx=".6" />
  </S>
);
export const IcZap = (p) => (
  <S {...p}>
    <path d="M9 1 3 9.5h4.5L7 15l6-8.5H8.5z" />
  </S>
);
export const IcPassport = (p) => (
  <S {...p}>
    <rect x="3" y="1.5" width="10" height="13" rx="1" />
    <circle cx="8" cy="6.5" r="2" />
    <path d="M4.8 12c.6-1.6 1.8-2.5 3.2-2.5s2.6.9 3.2 2.5" />
  </S>
);
export const IcSheet = (p) => (
  <S {...p}>
    <rect x="1.5" y="3" width="13" height="10" rx="1" />
    <rect x="3" y="4.5" width="2.5" height="3.2" rx=".3" />
    <rect x="6.75" y="4.5" width="2.5" height="3.2" rx=".3" />
    <rect x="10.5" y="4.5" width="2.5" height="3.2" rx=".3" />
    <rect x="3" y="8.3" width="2.5" height="3.2" rx=".3" />
    <rect x="6.75" y="8.3" width="2.5" height="3.2" rx=".3" />
  </S>
);
export const IcBatch = (p) => (
  <S {...p}>
    <rect x="4.5" y="1.5" width="10" height="8" rx="1" />
    <path d="M2.5 4v6.5a1 1 0 0 0 1 1H12" />
    <path d="M1 6v6.5a2 2 0 0 0 2 2h7" opacity=".55" />
    <path d="m7.5 5.5 1.5 1.5 2.5-3" />
  </S>
);
export const IcCompare = (p) => (
  <S {...p}>
    <rect x="1.5" y="2.5" width="13" height="11" rx="1" />
    <path d="M8 1v14" />
    <path d="M10 5.5h3M10 8h3M10 10.5h3" opacity=".6" />
  </S>
);
export const IcHead = (p) => (
  <S {...p}>
    <ellipse cx="8" cy="6.5" rx="3.5" ry="4.5" />
    <path d="M2 15c.8-2.2 3.2-3.5 6-3.5s5.2 1.3 6 3.5" />
    <path d="M1 2h2M13 2h2M1 11h2M13 11h2" opacity=".6" />
  </S>
);
export const IcBackground = (p) => (
  <S {...p}>
    <rect x="1.5" y="1.5" width="13" height="13" rx="1.5" />
    <circle cx="8" cy="6.8" r="2.3" fill="currentColor" stroke="none" opacity=".35" />
    <path d="M3.8 14.5c.7-2 2.3-3.2 4.2-3.2s3.5 1.2 4.2 3.2" />
  </S>
);

// ---- image editor
export const IcRotateLeft = (p) => (
  <S {...p}>
    <rect x="5.5" y="6.5" width="8" height="8" rx="1" />
    <path d="M2.5 9V6a3.5 3.5 0 0 1 3.5-3.5h3" />
    <path d="M7.5 1l1.5 1.5L7.5 4" />
  </S>
);
export const IcRotateRight = (p) => (
  <S {...p}>
    <rect x="2.5" y="6.5" width="8" height="8" rx="1" />
    <path d="M13.5 9V6A3.5 3.5 0 0 0 10 2.5H7" />
    <path d="M8.5 1L7 2.5 8.5 4" />
  </S>
);
export const IcFlipH = (p) => (
  <S {...p}>
    <path d="M8 1v14" strokeDasharray="1.5 1.5" />
    <path d="M6 3.5L1.5 12.5H6z" />
    <path d="M10 3.5l4.5 9H10z" fill="currentColor" fillOpacity=".35" />
  </S>
);
export const IcFlipV = (p) => (
  <S {...p}>
    <path d="M1 8h14" strokeDasharray="1.5 1.5" />
    <path d="M3.5 6l9-4.5V6z" />
    <path d="M3.5 10l9 4.5V10z" fill="currentColor" fillOpacity=".35" />
  </S>
);
export const IcStraighten = (p) => (
  <S {...p}>
    <path d="M1.5 12.5h13" />
    <path d="M3 11l10-6" />
    <path d="M10 12.5a5 5 0 0 0-1-3" />
  </S>
);
export const IcPerspective = (p) => (
  <S {...p}>
    <path d="M4.5 2.5h7l3 11h-13z" />
    <path d="M8 2.5v11M3 8h10" opacity=".55" />
  </S>
);
export const IcAdjust = (p) => (
  <S {...p}>
    <path d="M2 4h12M2 8h12M2 12h12" opacity=".55" />
    <circle cx="10" cy="4" r="1.5" fill="var(--bg-editor, #1e1e24)" />
    <circle cx="5" cy="8" r="1.5" fill="var(--bg-editor, #1e1e24)" />
    <circle cx="11.5" cy="12" r="1.5" fill="var(--bg-editor, #1e1e24)" />
  </S>
);
export const IcHeal = (p) => (
  <S {...p}>
    <rect x="1.2" y="5.3" width="13.6" height="5.4" rx="2.7" transform="rotate(-45 8 8)" />
    <rect x="5.6" y="5.6" width="4.8" height="4.8" rx=".6" transform="rotate(-45 8 8)" />
    <circle cx="7.3" cy="7.3" r=".4" fill="currentColor" stroke="none" />
    <circle cx="8.7" cy="8.7" r=".4" fill="currentColor" stroke="none" />
  </S>
);
export const IcClone = (p) => (
  <S {...p}>
    <path d="M6 1.5h4v3.2c0 1 .7 1.6 1.6 2.1l.4.2c.6.3 1 1 1 1.7V10H3v-1.3c0-.7.4-1.4 1-1.7l.4-.2C5.3 6.3 6 5.7 6 4.7z" />
    <path d="M2 12.5h12M3.5 14.5h9" />
  </S>
);
export const IcRedEye = (p) => (
  <S {...p}>
    <path d="M1 8s2.6-4.5 7-4.5S15 8 15 8s-2.6 4.5-7 4.5S1 8 1 8z" />
    <circle cx="8" cy="8" r="2.2" fill="currentColor" fillOpacity=".35" />
    <path d="M2 14L14 2" />
  </S>
);
export const IcHistogram = (p) => (
  <S {...p}>
    <path d="M1.5 14.5h13" />
    <path d="M2 14c1.5-1 2-6 3.5-6S7 12 8.5 12s1.5-9 3-9 1.5 9 3 11" />
  </S>
);

// Product mark: an aperture inside a passport frame
export const Logo = ({ size = 18 }) => (
  <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true">
    <defs>
      <linearGradient id="lg-a" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stopColor="#a78bfa" />
        <stop offset="1" stopColor="#22d3ee" />
      </linearGradient>
    </defs>
    <rect x="3" y="1.5" width="18" height="21" rx="4" fill="none" stroke="url(#lg-a)" strokeWidth="2" />
    <circle cx="12" cy="10" r="3.6" fill="url(#lg-a)" />
    <path d="M6.5 19c1.1-2.6 3.1-4 5.5-4s4.4 1.4 5.5 4" fill="none" stroke="url(#lg-a)" strokeWidth="2" strokeLinecap="round" />
  </svg>
);

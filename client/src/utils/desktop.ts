export interface DesktopMarker {
  version: string;
}

declare global {
  interface Window {
    __LIBRECHAT_DESKTOP__?: DesktopMarker;
  }
}

export function isDesktop(): boolean {
  return typeof window !== 'undefined' && window.__LIBRECHAT_DESKTOP__ != null;
}

export function getDesktopVersion(): string | null {
  if (typeof window === 'undefined') {
    return null;
  }
  return window.__LIBRECHAT_DESKTOP__?.version ?? null;
}

// The browser label (P9, spec/conventions.md section 7): one of six fixed ASCII values, so that no
// implementation needs Unicode normalization. It is a description for the device list on the phone,
// not a security check.

export const browserLabels = [
  "Safari on Mac",
  "Firefox on Mac",
  "Chrome on Mac",
  "Chrome on iPad",
  "Safari on iPad",
  "Web browser",
] as const;

export type BrowserLabel = (typeof browserLabels)[number];

/**
 * Picks the label from a user agent string. iPadOS asks for desktop sites by default, so an iPad's
 * user agent says "Macintosh"; a touch screen tells the two apart (maxTouchPoints > 1).
 */
export function browserLabelFor(userAgent: string, maxTouchPoints: number): BrowserLabel {
  const iPad = /\biPad\b/.test(userAgent) || (/\bMacintosh\b/.test(userAgent) && maxTouchPoints > 1);
  const mac = !iPad && /\bMacintosh\b/.test(userAgent);
  // Every iPadOS browser runs on WebKit and names itself with its own token.
  if (iPad) {
    if (/\bCriOS\//.test(userAgent)) {
      return "Chrome on iPad";
    }
    if (/\bSafari\//.test(userAgent) && !/\b(FxiOS|EdgiOS|OPiOS)\//.test(userAgent)) {
      return "Safari on iPad";
    }

    return "Web browser";
  }
  if (mac) {
    if (/\bFirefox\//.test(userAgent)) {
      return "Firefox on Mac";
    }
    if (/\bChrome\//.test(userAgent) && !/\b(Edg|OPR)\//.test(userAgent)) {
      return "Chrome on Mac";
    }
    if (/\bSafari\//.test(userAgent) && !/\bChrome\//.test(userAgent)) {
      return "Safari on Mac";
    }
  }

  return "Web browser";
}

/** The label of the browser this page runs in. */
export function currentBrowserLabel(): BrowserLabel {
  return browserLabelFor(navigator.userAgent, navigator.maxTouchPoints);
}

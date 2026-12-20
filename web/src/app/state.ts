// The app's screens and how the page picks one at boot. The pure parts live here so that tests can
// drive them; App.tsx owns the side effects (IndexedDB, the worker, the network).

import type { DeviceRecord } from "../keystore/idb";
import type { ServerState } from "../net/api";

export type Screen =
  /** Reading IndexedDB and asking the server for its state. */
  | { readonly kind: "boot" }
  /** The server could not be reached at boot. Nothing is erased. */
  | { readonly kind: "offline" }
  /** D2: this browser cannot hold its keys under a PRF passkey. */
  | { readonly kind: "unsupported" }
  /** An unclaimed installation, opened with its setup address: show the claim QR code. */
  | { readonly kind: "setup"; readonly setupToken: string }
  /** An unclaimed installation, opened without a setup address. */
  | { readonly kind: "notSetUp" }
  /** A claimed installation that this browser is not paired with. */
  | { readonly kind: "pair" }
  /** A paired browser whose keys are locked. */
  | { readonly kind: "lock" }
  /** Paired and unlocked, before the first snapshot: "Open LedgerNode on your iPhone". */
  | { readonly kind: "waiting" }
  /** Paired, unlocked and showing data (M21, M22). */
  | { readonly kind: "unlocked" }
  /** This browser erased itself: it was revoked, the installation was wiped, or pairing failed. */
  | { readonly kind: "disconnected" };

const setupPrefix = "#setup=";
const tokenPattern = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;

/**
 * Reads the setup token from a `#setup=` fragment and removes the fragment from the address bar
 * at once, before anything else runs, so that it is not left in the history (web-pair.md part 1).
 * Returns the token only if it is canonical base64url of 32 bytes.
 */
export function takeSetupToken(location: Pick<Location, "hash" | "pathname" | "search">, history: Pick<History, "replaceState">): string | undefined {
  if (!location.hash.startsWith(setupPrefix)) {
    return undefined;
  }
  const token = location.hash.slice(setupPrefix.length);
  history.replaceState(null, "", location.pathname + location.search);

  return tokenPattern.test(token) ? token : undefined;
}

export interface BootFacts {
  readonly setupToken: string | undefined;
  readonly record: DeviceRecord | undefined;
  /** Undefined when the server could not be reached. */
  readonly serverState: ServerState | undefined;
  readonly webAuthn: boolean;
}

/** Picks the first screen. */
export function bootScreen(facts: BootFacts): Screen {
  if (facts.record?.stage === "paired") {
    // The keys stay locked until the passkey opens them, whatever the server says now.
    return facts.webAuthn ? { kind: "lock" } : { kind: "unsupported" };
  }
  switch (facts.serverState) {
    case undefined:
      return { kind: "offline" };
    case "unclaimed":
      return facts.setupToken === undefined ? { kind: "notSetUp" } : { kind: "setup", setupToken: facts.setupToken };
    case "claimed":
      return facts.webAuthn ? { kind: "pair" } : { kind: "unsupported" };
  }
}

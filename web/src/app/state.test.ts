import { encode } from "uqr";
import { fileSend } from "../files/DropZone";
import type { DeviceRecord } from "../keystore/idb";
import { describe, expect, it } from "../test/runner";
import { selectedCurrency } from "../views/currency";
import {
  addFilter,
  choosePeriod,
  defaultSort,
  filters,
  pageSize,
  periodChoice as filterPeriodChoice,
  rowLimit,
  searchText,
  sortChoice,
  toggleType,
  typeChoice,
} from "../views/filters";
import { periodChoice as viewPeriodChoice } from "../views/period";
import { waitingOpen } from "../views/WaitingPanel";
import { clearSessionState } from "./App";
import { bootScreen, takeSetupToken } from "./state";
import { ToastRegion, showToast } from "./Toast";
import { h, render } from "preact";

const token = "q2v8fP1n6Vd4Zr0Jx3Bk7Tq9Lm5Hc1Ys8Wn2Ge4Ra6A";

function fakeHistory() {
  const calls: string[] = [];

  return {
    calls,
    replaceState: (_data: unknown, _unused: string, url?: string | URL | null) => {
      calls.push(String(url));
    },
  };
}

const enrolled = { stage: "enrolled" } as DeviceRecord;
const paired = { stage: "paired" } as DeviceRecord;

describe("app state", () => {
  it("takes a canonical setup token and strips the fragment at once", () => {
    const history = fakeHistory();
    expect(takeSetupToken({ hash: `#setup=${token}`, pathname: "/", search: "" }, history)).toBe(token);
    expect(history.calls).toEqual(["/"]);
  });

  it("strips a malformed setup fragment too, but returns no token", () => {
    for (const bad of [`#setup=${token}x`, "#setup=", `#setup=${token.slice(0, 42)}B`, "#setup=a+b/c"]) {
      const history = fakeHistory();
      expect(takeSetupToken({ hash: bad, pathname: "/app", search: "?x=1" }, history)).toBe(undefined);
      expect(history.calls).toEqual(["/app?x=1"]);
    }
  });

  it("leaves other fragments alone", () => {
    const history = fakeHistory();
    expect(takeSetupToken({ hash: "#accounts", pathname: "/", search: "" }, history)).toBe(undefined);
    expect(history.calls).toEqual([]);
  });

  it("picks the first screen", () => {
    const facts = { setupToken: undefined, record: undefined, serverState: undefined, webAuthn: true } as const;
    expect(bootScreen({ ...facts, record: paired, serverState: "unclaimed" })).toEqual({ kind: "lock" });
    expect(bootScreen({ ...facts, record: paired, webAuthn: false })).toEqual({ kind: "unsupported" });
    expect(bootScreen(facts)).toEqual({ kind: "offline" });
    expect(bootScreen({ ...facts, serverState: "unclaimed" })).toEqual({ kind: "notSetUp" });
    expect(bootScreen({ ...facts, serverState: "unclaimed", setupToken: token })).toEqual({ kind: "setup", setupToken: token });
    expect(bootScreen({ ...facts, serverState: "claimed" })).toEqual({ kind: "pair" });
    expect(bootScreen({ ...facts, serverState: "claimed", record: enrolled })).toEqual({ kind: "pair" });
    expect(bootScreen({ ...facts, serverState: "claimed", webAuthn: false })).toEqual({ kind: "unsupported" });
  });

  it("fits a full pairing QR text in a QR code a phone camera reads easily", () => {
    // The longest pairing text: two 87-character keys, a 43-character ID and secret, a UUID, the
    // longest label and a long tailnet origin.
    const text =
      '{"browser_device_id":"11111111-2222-4333-8444-5555555555aa","browser_label":"Firefox on Mac",' +
      `"browser_recipient_public_key":"${"B".repeat(87)}","browser_signing_public_key":"${"B".repeat(87)}",` +
      '"origin":"https://ln-web.example.ts.net","pairing_id":"' + "A".repeat(43) + '","pairing_secret":"' +
      "A".repeat(43) + '","protocol":"ln-web-pair","v":1}';
    const qr = encode(text, { ecc: "M", border: 4 });
    expect(qr.version <= 20).toBe(true);
  });

  it("clears all module-level UI session state on lock (F-04)", async () => {
    const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
    const host = document.createElement("div");
    document.body.append(host);
    render(h(ToastRegion, null), host);
    try {
      addFilter({ field: "payee", op: "oneOf", values: ["p1"], labels: ["Secret Payee"] });
      toggleType("expense");
      choosePeriod("thisMonth");
      searchText.value = "salary bonus";
      sortChoice.value = { key: "amount", direction: "ascending" };
      rowLimit.value = pageSize * 3;
      viewPeriodChoice.value = { currency: "EUR", key: "month:2026-10" };
      selectedCurrency.value = "EUR";
      waitingOpen.value = true;
      fileSend.value = { kind: "sent", name: "bank-statement.pdf", itemId: "item-1" };
      showToast({ message: "Deleted Secret Payee" });
      await wait(10);
      expect(document.getElementById("toast")?.textContent ?? "").toContain("Secret Payee");

      clearSessionState();
      await wait(10);

      expect(filters.value).toEqual([]);
      expect(typeChoice.value).toEqual([]);
      expect(filterPeriodChoice.value).toBe(null);
      expect(searchText.value).toBe("");
      expect(sortChoice.value).toEqual(defaultSort);
      expect(rowLimit.value).toBe(pageSize);
      expect(viewPeriodChoice.value).toBe(null);
      expect(selectedCurrency.value).toBe("");
      expect(waitingOpen.value).toBe(false);
      expect(fileSend.value).toBe(null);
      expect(document.getElementById("toast")).toBe(null);
    } finally {
      clearSessionState();
      render(null, host);
      host.remove();
    }
  });
});

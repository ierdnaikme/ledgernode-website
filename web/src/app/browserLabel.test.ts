import { describe, expect, it } from "../test/runner";
import { browserLabelFor, browserLabels } from "./browserLabel";

const agents: readonly (readonly [string, number, string])[] = [
  [
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.5 Safari/605.1.15",
    0,
    "Safari on Mac",
  ],
  ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:158.0) Gecko/20100101 Firefox/158.0", 0, "Firefox on Mac"],
  [
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36",
    0,
    "Chrome on Mac",
  ],
  [
    "Mozilla/5.0 (iPad; CPU OS 27_0_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/156.0.0.0 Mobile/15E148 Safari/604.1",
    5,
    "Chrome on iPad",
  ],
  // iPadOS Safari asks for the desktop site, so it says Macintosh; the touch points give it away.
  [
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Safari/605.1.15",
    5,
    "Safari on iPad",
  ],
  [
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36 Edg/156.0.0.0",
    0,
    "Web browser",
  ],
  ["Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/156.0.0.0 Safari/537.36", 0, "Web browser"],
  ["Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:158.0) Gecko/20100101 Firefox/158.0", 0, "Web browser"],
];

describe("browserLabel", () => {
  it("maps each supported browser to its P9 label", () => {
    for (const [agent, touchPoints, want] of agents) {
      expect(browserLabelFor(agent, touchPoints)).toBe(want);
    }
  });

  it("only uses labels that are 1 to 64 bytes of printable ASCII without edge spaces", () => {
    for (const label of browserLabels) {
      expect(/^[\x21-\x7e](?:[\x20-\x7e]{0,62}[\x21-\x7e])?$/.test(label)).toBe(true);
    }
  });
});

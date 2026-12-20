import { render } from "preact";
import { describe, expect, it } from "../test/runner";
import { Avatar, ChangeChip, changeOf, changeText, FigureTiles, ShareBar, shareFractions } from "./Figures";

describe("the change chip", () => {
  it("says as usual within ±5%, inclusive", () => {
    expect(changeOf(10_500n, 10_000n).kind).toBe("usual");
    expect(changeOf(9_500n, 10_000n).kind).toBe("usual");
    expect(changeOf(10_000n, 10_000n).kind).toBe("usual");
    expect(changeOf(10_501n, 10_000n).kind).toBe("up");
    expect(changeOf(9_499n, 10_000n).kind).toBe("down");
    expect(changeText(changeOf(10_400n, 10_000n))).toBe("as usual");
  });

  it("shows the change in percent, up and down", () => {
    expect(changeText(changeOf(13_100n, 10_000n))).toBe("▲ 31%");
    expect(changeText(changeOf(9_100n, 10_000n))).toBe("▼ 9%");
    expect(changeOf(13_100n, 10_000n).fraction).toBe(0.31);
  });

  it("says new without history, and as usual for nothing against nothing", () => {
    expect(changeOf(5_000n, null).kind).toBe("new");
    expect(changeOf(5_000n, 0n).kind).toBe("new");
    expect(changeText(changeOf(5_000n, null))).toBe("new");
    expect(changeOf(0n, 0n).kind).toBe("usual");
    expect(changeOf(0n, null).kind).toBe("usual");
  });

  it("keeps its precision for amounts beyond 2^53", () => {
    const big = 2n ** 60n;
    expect(changeOf(big + big / 20n, big).kind).toBe("usual");
    expect(changeOf(big + big / 19n, big).kind).toBe("up");
  });

  it("is amber when up and green when down", () => {
    const host = document.createElement("div");
    document.body.append(host);
    try {
      render(
        <>
          <ChangeChip id="c-up" current={200n} previous={100n} />
          <ChangeChip id="c-down" current={50n} previous={100n} />
          <ChangeChip id="c-new" current={50n} previous={null} />
        </>,
        host,
      );
      expect(host.querySelector("#c-up")?.className).toBe("change-chip up");
      expect(host.querySelector("#c-up")?.textContent).toBe("▲ 100%");
      expect(host.querySelector("#c-down")?.className).toBe("change-chip down");
      expect(host.querySelector("#c-down")?.textContent).toBe("▼ 50%");
      expect(host.querySelector("#c-new")?.className).toBe("change-chip new");
    } finally {
      render(null, host);
      host.remove();
    }
  });
});

describe("the share bar, figure tiles and avatar", () => {
  it("draws positive parts by their share of the positive total", () => {
    const parts = [
      { id: "a", label: "A", value: 750n, colour: "red" },
      { id: "b", label: "B", value: 250n, colour: "blue" },
      { id: "c", label: "C", value: -100n, colour: "green" },
    ];
    expect(shareFractions(parts)).toEqual([0.75, 0.25, 0]);
    expect(shareFractions([{ id: "z", label: "Z", value: 0n, colour: "red" }])).toEqual([0]);
    const host = document.createElement("div");
    document.body.append(host);
    try {
      render(<ShareBar parts={parts} label="Shares" />, host);
      const drawn = [...host.querySelectorAll<HTMLElement>(".share-part")];
      expect(drawn.map((part) => part.style.width)).toEqual(["75%", "25%"]);
      expect([...host.querySelectorAll(".share-percent")].map((p) => p.textContent)).toEqual(["75%", "25%", "0%"]);
      render(<FigureTiles figures={[{ id: "f-one", label: "One", value: "€1.00", note: "a note" }]} />, host);
      expect(host.querySelector("#f-one")?.textContent).toBe("€1.00");
      expect(host.querySelector(".figure-tile dt")?.textContent).toBe("One");
      expect(host.querySelector(".figure-note")?.textContent).toBe("a note");
      render(
        <>
          <FigureTiles
            standalone
            figures={[
              {
                id: "f-two",
                label: "Net worth",
                value: "€10.00",
                note: "up",
                noteClass: "pos",
                icon: "wallet",
                iconHue: "blue",
                href: "#/accounts",
                extra: <span id="f-extra">spark</span>,
              },
              { id: "f-three", label: "Left over", value: "€5.00", hue: "ok", valueClass: "pos" },
            ]}
          />
          <Avatar name="Supermarket Alfa" size="lg" />
        </>,
        host,
      );
      expect(host.querySelector(".figure-tiles.standalone") !== null).toBe(true);
      expect(host.querySelector(".figure-tile.standalone.linked .figure-icon.hue-blue") !== null).toBe(true);
      expect(host.querySelector<HTMLAnchorElement>(".figure-tile-link")?.getAttribute("href")).toBe("#/accounts");
      expect(host.querySelector("#f-extra")?.textContent).toBe("spark");
      expect(host.querySelector(".figure-tile.tinted.hue-ok dd.pos")?.textContent).toBe("€5.00");
      expect(host.querySelector(".avatar.lg")?.textContent).toBe("S");
    } finally {
      render(null, host);
      host.remove();
    }
  });
});

import { render } from "preact";
import { useState } from "preact/hooks";
import { describe, expect, it } from "../test/runner";
import { ListDetail, groupRuns, stepRow } from "./ListDetail";

const rows = [{ id: "a" }, { id: "b" }, { id: "c" }];

function Harness({ start = null as string | null, grouped = false, openSheet = undefined as boolean | undefined }) {
  const [picked, setPicked] = useState<string | null>(start);

  return (
    <ListDetail
      id="ld-test"
      label="Rows"
      rows={rows}
      picked={picked}
      onPick={setPicked}
      renderRow={(row) => <span>{row.id}</span>}
      detail={
        <div>
          <p id="ld-test-picked">{picked}</p>
          <button type="button" id="ld-test-action">
            Act
          </button>
        </div>
      }
      detailLabel="Row detail"
      placeholder={<p id="ld-test-none">Pick a row</p>}
      groupOf={grouped ? (row) => ({ key: row.id === "c" ? "second" : "first", label: row.id === "c" ? "Second" : "First" }) : undefined}
      openSheet={openSheet}
    />
  );
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

function press(target: Element, key: string): void {
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
}

async function mount(width: string, start: string | null = null, options: { grouped?: boolean; openSheet?: boolean } = {}): Promise<{ host: HTMLElement; done: () => void }> {
  const host = document.createElement("div");
  host.style.width = width;
  document.body.append(host);
  render(<Harness start={start} grouped={options.grouped ?? false} openSheet={options.openSheet} />, host);
  await settle();

  return {
    host,
    done: () => {
      render(null, host);
      host.remove();
    },
  };
}

const rowEl = (host: HTMLElement, id: string): HTMLElement => host.querySelector<HTMLElement>(`[data-row-id="${id}"]`)!;
const pickedId = (host: HTMLElement): string | null => host.querySelector("[aria-selected=true]")?.getAttribute("data-row-id") ?? null;

describe("ListDetail", () => {
  it("steps rows, clamping at both ends", () => {
    expect(stepRow(["a", "b", "c"], null, 1)).toBe("a");
    expect(stepRow(["a", "b", "c"], null, -1)).toBe("c");
    expect(stepRow(["a", "b", "c"], "c", 1)).toBe("c");
    expect(stepRow(["a", "b", "c"], "a", -5)).toBe("a");
    expect(stepRow(["a", "b", "c"], "gone", 1)).toBe("a");
    expect(stepRow([], "a", 1)).toBe(undefined);
  });

  it("moves the selection with ↑/↓ and J/K, and the focus and the detail follow", async () => {
    const { host, done } = await mount("1200px");
    try {
      expect(host.querySelector("#ld-test-none") !== null).toBe(true);
      rowEl(host, "a").focus();
      press(rowEl(host, "a"), "ArrowDown");
      await settle();
      expect(host.querySelector("#ld-test-picked")?.textContent).toBe("a");
      press(rowEl(host, "a"), "ArrowDown");
      await settle();
      expect(pickedId(host)).toBe("b");
      expect(document.activeElement).toBe(rowEl(host, "b"));
      press(rowEl(host, "b"), "j");
      await settle();
      expect(pickedId(host)).toBe("c");
      press(rowEl(host, "c"), "k");
      await settle();
      expect(pickedId(host)).toBe("b");
      press(rowEl(host, "b"), "ArrowUp");
      await settle();
      expect(pickedId(host)).toBe("a");
      expect(host.querySelector("#ld-test-picked")?.textContent).toBe("a");
      expect(document.activeElement).toBe(rowEl(host, "a"));
      // Only the picked row is in the tab order.
      expect([...host.querySelectorAll("[role=option]")].map((r) => (r as HTMLElement).tabIndex).join(",")).toBe("0,-1,-1");
    } finally {
      done();
    }
  });

  it("moves the focus into the detail on Enter", async () => {
    const { host, done } = await mount("1200px", "b");
    try {
      rowEl(host, "b").focus();
      press(rowEl(host, "b"), "Enter");
      await settle();
      expect(document.activeElement?.id).toBe("ld-test-action");
      expect(host.querySelector("dialog") === null).toBe(true);
    } finally {
      done();
    }
  });

  it("opens the detail in a sheet below 50rem, and Escape returns the focus to the row", async () => {
    const { host, done } = await mount("600px");
    try {
      expect(host.querySelector(".list-detail.narrow") !== null).toBe(true);
      expect(host.querySelector("#ld-test-detail") === null).toBe(true);
      rowEl(host, "c").focus();
      rowEl(host, "c").click();
      await settle();
      const sheet = host.querySelector<HTMLDialogElement>("#ld-test-sheet")!;
      expect(sheet.open).toBe(true);
      expect(sheet.querySelector("#ld-test-picked")?.textContent).toBe("c");
      sheet.dispatchEvent(new Event("cancel", { cancelable: true }));
      await settle();
      expect(host.querySelector("#ld-test-sheet") === null).toBe(true);
      expect(document.activeElement).toBe(rowEl(host, "c"));
      expect(pickedId(host)).toBe("c");
      // Enter on a row opens the sheet again.
      press(rowEl(host, "c"), "Enter");
      await settle();
      expect(host.querySelector<HTMLDialogElement>("#ld-test-sheet")?.open).toBe(true);
      host.querySelector<HTMLButtonElement>("#ld-test-sheet .ld-sheet-head button")!.click();
      await settle();
      expect(host.querySelector("#ld-test-sheet") === null).toBe(true);
      expect(document.activeElement).toBe(rowEl(host, "c"));
    } finally {
      done();
    }
  });

  it("groups consecutive rows under headings, and the keys walk across groups", async () => {
    expect(groupRuns(["a", "a", "b", "a"], (x) => ({ key: x, label: x })).map((run) => `${run.group.key}${String(run.rows.length)}`).join(",")).toBe("a2,b1,a1");
    const { host, done } = await mount("1200px", "b", { grouped: true });
    try {
      const groups = [...host.querySelectorAll<HTMLElement>("#ld-test-list > li[role=group]")];
      expect(groups.map((g) => g.querySelector(".ld-group-head")!.textContent).join(",")).toBe("First,Second");
      expect(groups[1]!.getAttribute("aria-labelledby")).toBe("ld-test-group-second");
      expect(groups[0]!.querySelectorAll("[role=option]").length).toBe(2);
      rowEl(host, "b").focus();
      press(rowEl(host, "b"), "ArrowDown");
      await settle();
      expect(pickedId(host)).toBe("c");
      expect(document.activeElement).toBe(rowEl(host, "c"));
    } finally {
      done();
    }
  });

  it("keeps the sheet closed on arrival when the caller says the pick is only a default", async () => {
    const { host, done } = await mount("600px", "b", { openSheet: false });
    try {
      expect(host.querySelector("#ld-test-sheet") === null).toBe(true);
      rowEl(host, "b").click();
      await settle();
      expect(host.querySelector<HTMLDialogElement>("#ld-test-sheet")?.open).toBe(true);
    } finally {
      done();
    }
  });

  it("frames the list header, footer and detail card when given", async () => {
    const host = document.createElement("div");
    host.style.width = "1200px";
    document.body.append(host);
    try {
      render(
        <ListDetail
          id="ld-framed"
          label="Rows"
          rows={rows}
          picked="a"
          onPick={() => undefined}
          renderRow={(row) => <span>{row.id}</span>}
          detail={<p>Detail A</p>}
          detailLabel="Row detail"
          listHeader={<div id="ld-hdr">Header</div>}
          listFooter={<div id="ld-ftr">3 rows</div>}
        />,
        host,
      );
      await settle();
      expect(host.querySelector(".ld-list-card .ld-list-head #ld-hdr")?.textContent).toBe("Header");
      expect(host.querySelector(".ld-list-card .ld-list-foot #ld-ftr")?.textContent).toBe("3 rows");
      expect(host.querySelector("#ld-framed-detail.ld-detail-card")?.textContent).toBe("Detail A");
    } finally {
      render(null, host);
      host.remove();
    }
  });
});

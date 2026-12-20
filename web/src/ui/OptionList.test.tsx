import { render } from "preact";
import { describe, expect, it } from "../test/runner";
import { type Option, OptionList, moveActive, optionId } from "./OptionList";
import { placePopover } from "./PickerPopover";

const options: readonly Option[] = [
  { id: "g", label: "Groceries", tint: "green" },
  { id: "d", label: "Dining out", meta: "Expense" },
  { id: "new", label: "Create “Pets”", create: true },
];

function mount(props: Partial<Parameters<typeof OptionList>[0]> & { onPick?: (o: Option, i: number) => void }) {
  const host = document.createElement("div");
  document.body.append(host);
  render(<OptionList options={options} active={-1} onPick={() => undefined} {...props} />, host);

  return { host, done: () => { render(null, host); host.remove(); } };
}

describe("OptionList", () => {
  it("renders a listbox of options with the ids aria-activedescendant needs", () => {
    const { host, done } = mount({ active: 1 });
    const list = host.querySelector("ul")!;
    expect(list.getAttribute("role")).toBe("listbox");
    const items = [...host.querySelectorAll("li[role=option]")];
    expect(items.map((li) => li.id).join(",")).toBe([0, 1, 2].map((i) => optionId("qe-options", i)).join(","));
    expect(items[1]!.classList.contains("active")).toBe(true);
    expect(items[0]!.classList.contains("active")).toBe(false);
    done();
  });

  it("shows a tint dot, the meta text and a create row", () => {
    const { host, done } = mount({});
    expect(host.querySelector("li:nth-child(1) .dot.tint-green")).not.toBe(null);
    expect(host.querySelector("li:nth-child(2) .option-meta")!.textContent).toBe("Expense");
    expect(host.querySelector("li:nth-child(3)")!.classList.contains("create")).toBe(true);
    done();
  });

  it("marks the selected option, one or several", () => {
    const one = mount({ selected: "d" });
    expect([...one.host.querySelectorAll("li")].map((li) => li.getAttribute("aria-selected"))).toEqual(["false", "true", "false"]);
    one.done();
    const many = mount({ selected: new Set(["g", "new"]), multi: true });
    expect([...many.host.querySelectorAll("li")].map((li) => li.getAttribute("aria-selected"))).toEqual(["true", "false", "true"]);
    expect(many.host.querySelector("ul")!.getAttribute("aria-multiselectable")).toBe("true");
    many.done();
    const list = mount({ selected: ["g"] });
    expect(list.host.querySelectorAll("li[aria-selected=true]").length).toBe(1);
    list.done();
  });

  it("calls onPick with the option and its index", () => {
    const picked: string[] = [];
    const { host, done } = mount({ onPick: (o, i) => picked.push(`${o.id}@${i}`) });
    (host.querySelectorAll("li")[2] as HTMLElement).click();
    (host.querySelectorAll("li")[0] as HTMLElement).click();
    expect(picked.join(",")).toBe("new@2,g@0");
    done();
  });

  it("says nothing matches when there are no options, and sets a column count", () => {
    const { host, done } = mount({ options: [], columns: 3 });
    expect(host.querySelector(".option-empty")!.textContent).toBe("Nothing matches.");
    expect(host.querySelectorAll("li[role=option]").length).toBe(0);
    expect(host.querySelector("ul")!.style.gridTemplateColumns).toBe("repeat(3, minmax(0px, 1fr))");
    done();
  });
});

describe("moveActive", () => {
  it("moves and wraps at both ends", () => {
    expect(moveActive(0, 1, 3)).toBe(1);
    expect(moveActive(2, 1, 3)).toBe(0);
    expect(moveActive(0, -1, 3)).toBe(2);
    expect(moveActive(1, -1, 3)).toBe(0);
  });

  it("starts at the first or last when nothing is active, and handles no options", () => {
    expect(moveActive(-1, 1, 3)).toBe(0);
    expect(moveActive(-1, -1, 3)).toBe(2);
    expect(moveActive(5, 1, 3)).toBe(0);
    expect(moveActive(0, 1, 0)).toBe(-1);
  });
});

describe("placePopover", () => {
  const rect = (top: number, left: number, width: number, height: number) => ({ top, left, width, height, bottom: top + height, right: left + width }) as DOMRect;
  const viewport = { width: 1000, height: 800 };

  it("opens below the anchor when there is room", () => {
    const place = placePopover(rect(100, 200, 120, 30), viewport, 300);
    expect(place.top).toBe(134);
    expect(place.left).toBe(200);
    expect(place.width).toBe(240);
  });

  it("flips above the anchor when there is no room below and more above", () => {
    const place = placePopover(rect(700, 200, 120, 30), viewport, 300);
    expect(place.top).toBe(700 - 4 - 300);
  });

  it("keeps the popover inside the viewport horizontally", () => {
    const place = placePopover(rect(100, 950, 120, 30), viewport, 200);
    expect(place.left + place.width).toBe(992);
  });
});

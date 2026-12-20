import { render } from "preact";
import { describe, expect, it } from "../test/runner";
import { type Selection, SelectionBar, actionsFor, rangeBetween, shortWhy, useSelection } from "./SelectionBar";
import { maxSelection } from "./bulkEligibility";

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function mountBar(props: Partial<Parameters<typeof SelectionBar>[0]> = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  const log: string[] = [];
  const draw = (extra: Partial<Parameters<typeof SelectionBar>[0]> = {}): void => {
    render(
      <SelectionBar
        count={3}
        matching={10}
        actions={actionsFor(["transaction.update.v1", "transaction.delete.v1"])}
        notSent={[]}
        onAction={(action) => log.push(action)}
        onSelectAll={() => log.push("all")}
        onClear={() => log.push("clear")}
        {...props}
        {...extra}
      />,
      host,
    );
  };
  draw();

  return {
    host,
    log,
    draw,
    done: () => {
      render(null, host);
      host.remove();
    },
  };
}

describe("the selection bar", () => {
  it("is a named toolbar with the count and the seven actions, Delete last", () => {
    const bar = mountBar();
    try {
      const toolbar = bar.host.querySelector("#selection-bar")!;
      expect(toolbar.getAttribute("role")).toBe("toolbar");
      expect(toolbar.getAttribute("aria-label")).toBe("Change the selected transactions");
      expect(bar.host.querySelector("#selection-count")!.textContent).toBe("3 selected");
      const names = [...bar.host.querySelectorAll("button[data-bulk]")].map((b) => b.getAttribute("data-bulk"));
      expect(names).toEqual(["editCategory", "editPayee", "editDate", "editNotes", "addTag", "removeTag", "delete"]);
      expect(bar.host.querySelector('button[data-bulk="delete"]')!.className).toContain("neg");
      // Icon-only layouts keep a name for readers.
      expect(bar.host.querySelector('button[data-bulk="editDate"]')!.getAttribute("aria-label")).toBe("Set date");
      expect(bar.host.querySelector("#selection-clear")!.getAttribute("aria-label")).toBe("Clear selection");
    } finally {
      bar.done();
    }
  });

  it("hides at zero", () => {
    const bar = mountBar({ count: 0 });
    try {
      expect(bar.host.querySelector("#selection-bar")).toBe(null);
    } finally {
      bar.done();
    }
  });

  it("offers Select all while fewer than the matching rows (up to the cap) are selected", () => {
    const bar = mountBar();
    try {
      expect(bar.host.querySelector("#selection-all")!.textContent).toBe("Select all 10 matching");
      bar.draw({ count: 10 });
      expect(bar.host.querySelector("#selection-all")).toBe(null);
      bar.draw({ count: 5, matching: 1000 });
      expect(bar.host.querySelector("#selection-all")!.textContent).toBe(`Select all ${String(maxSelection)} matching`);
      bar.draw({ count: maxSelection, matching: 1000 });
      expect(bar.host.querySelector("#selection-all")).toBe(null);
    } finally {
      bar.done();
    }
  });

  it("offers only the actions the phone takes", () => {
    expect(actionsFor(["transaction.update.v1"])).toEqual(["editCategory", "editPayee", "editDate", "editNotes", "addTag", "removeTag"]);
    expect(actionsFor(["transaction.delete.v1"])).toEqual(["delete"]);
    expect(actionsFor(["transaction.create.v1"])).toEqual([]);
  });

  it("reports the action, Select all and clear", () => {
    const bar = mountBar();
    try {
      bar.host.querySelector<HTMLElement>('button[data-bulk="addTag"]')!.click();
      bar.host.querySelector<HTMLElement>("#selection-all")!.click();
      bar.host.querySelector<HTMLElement>("#selection-clear")!.click();
      expect(bar.log).toEqual(["addTag", "all", "clear"]);
    } finally {
      bar.done();
    }
  });

  it("names the rows a bulk send left out, with short reasons", () => {
    const bar = mountBar({
      notSent: [
        { id: "a", name: "IKEA", why: shortWhy("bulk.blocker.requiresUnsplitTransactions", "editCategory") },
        { id: "b", name: "Opening balance", why: shortWhy("edit.blocked.type", "editCategory") },
      ],
    });
    try {
      const result = bar.host.querySelector("#selection-result")!;
      expect(result.getAttribute("role")).toBe("status");
      expect(result.textContent).toContain("Not sent, still selected:");
      expect(result.textContent).toContain("IKEA (split)");
      expect(result.textContent).toContain("Opening balance (iPhone only)");
    } finally {
      bar.done();
    }
  });
});

describe("short reasons", () => {
  it("map the long messages, and a removed tag the row lacks reads as such", () => {
    expect(shortWhy("bulk.skip.noChange", "editCategory")).toBe("already like that");
    expect(shortWhy("bulk.skip.noChange", "removeTag")).toBe("doesn't have the tag");
    expect(shortWhy("bulk.skip.waiting", "editNotes")).toBe("a change is already waiting");
    expect(shortWhy("bulk.blocker.requiresCompatibleCategoryKind", "editCategory")).toBe("income vs. expense category");
    expect(shortWhy("edit.blocked.archived", "delete")).toBe("archived account");
    expect(shortWhy("edit.error.tooLarge", "editNotes")).toBe("too large");
    // A reason without a short word keeps its message.
    expect(shortWhy("entry.error.dateBeforeStart", "editDate")).toBe("The date is before the account's balance start date.");
  });
});

describe("range selection", () => {
  const order = ["a", "b", "c", "d", "e"];

  it("takes the rows between the anchor and the target, in either direction", () => {
    expect(rangeBetween(order, "b", "d")).toEqual(["b", "c", "d"]);
    expect(rangeBetween(order, "d", "b")).toEqual(["b", "c", "d"]);
    expect(rangeBetween(order, null, "c")).toEqual(["c"]);
    expect(rangeBetween(order, "gone", "c")).toEqual(["c"]);
  });

  function harness(): { read: () => Selection; done: () => void } {
    let current: Selection | undefined;
    function Probe() {
      current = useSelection();

      return null;
    }
    const host = document.createElement("div");
    render(<Probe />, host);

    return { read: () => current!, done: () => render(null, host) };
  }

  it("selects from the last ticked row with Shift, keeps earlier ones, and caps", async () => {
    const probe = harness();
    try {
      probe.read().toggle("b");
      await settle();
      probe.read().toggle("d", order);
      await settle();
      expect(probe.read().selected).toEqual(["b", "c", "d"]);
      probe.read().toggle("a");
      await settle();
      expect(probe.read().selected).toEqual(["b", "c", "d", "a"]);
      probe.read().toggle("c");
      await settle();
      expect(probe.read().selected).toEqual(["b", "d", "a"]);
      probe.read().clear();
      await settle();
      expect(probe.read().selected).toEqual([]);
      probe.read().set(Array.from({ length: maxSelection + 5 }, (_, i) => String(i)));
      await settle();
      expect(probe.read().selected.length).toBe(maxSelection);
    } finally {
      probe.done();
    }
  });

  it("keeps only the rows not sent after a bulk send, and forgets them when the selection changes", async () => {
    const probe = harness();
    try {
      probe.read().set(["a", "b", "c"]);
      await settle();
      probe.read().finish([{ id: "b", name: "IKEA", why: "split" }]);
      await settle();
      expect(probe.read().selected).toEqual(["b"]);
      expect(probe.read().notSent.length).toBe(1);
      probe.read().toggle("a");
      await settle();
      expect(probe.read().notSent.length).toBe(0);
      expect(probe.read().selected).toEqual(["b", "a"]);
    } finally {
      probe.done();
    }
  });
});

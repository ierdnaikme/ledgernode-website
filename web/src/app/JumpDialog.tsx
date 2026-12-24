// "Jump to…": a dialog with one search field over one option list of pages,
// accounts, categories, payees and (from mirror minor 1) products, folded as the phone folds. Picking
// an entry opens its route: an account opens Transactions filtered to it; a category, a payee or a
// product opens its view with it picked. Opened from the sidebar, ⌘K / Ctrl+K and `/`.
import { useEffect, useState } from "preact/hooks";
import { ledgerFold } from "../db/fold";
import { t, type MessageKey } from "../i18n/i18n";
import type { ReportClient } from "../reports/run";
import { Dialog } from "../ui/Dialog";
import { type Option, OptionList, moveActive, optionId } from "../ui/OptionList";
import { loadOptions } from "../views/transactionsQuery";
import { Icon } from "./icons";
import { type Route, type ViewId, productToken, routeTo } from "./route";
import { isMacPlatform } from "./shortcuts";

export type JumpGroup = "pages" | "accounts" | "categories" | "payees" | "products";

export interface JumpEntry {
  /** Unique across groups: the group's letter and the item's id. */
  readonly key: string;
  readonly group: JumpGroup;
  readonly name: string;
  /** Other texts that find the entry: a product's common name and its receipt texts. */
  readonly alsoFoundBy?: readonly string[];
  readonly route: Route;
}

/** The names the dialog searches, read once per data revision. */
export interface JumpData {
  readonly accounts: readonly { readonly id: string; readonly name: string }[];
  readonly categories: readonly { readonly id: string; readonly name: string }[];
  readonly payees: readonly { readonly id: string; readonly name: string }[];
  /** Empty under minor 0, which has no receipt tables (trap T9). */
  readonly products: readonly JumpProduct[];
}

/** A product: its lines share a product of the phone, or else their text (see `productsList.ts`). */
export interface JumpProduct {
  /** What its address names it by: the product's id, or the token of its text. */
  readonly token: string;
  readonly name: string;
  readonly commonName: string | null;
  readonly texts: readonly string[];
}

/**
 * One row per receipt text. Its label is its product's name, else its memory's display text, else the
 * most recent line's description.
 */
const productsSql = `
WITH dated AS (
    SELECT l.id AS line_id, l.normalized_key AS normalized_key, l.description AS description,
           COALESCE(d.reporting_date, t.transaction_date) AS line_date
    FROM receipt_lines l
    JOIN receipts r ON r.id = l.receipt_id
    JOIN transactions t ON t.id = r.transaction_id
    LEFT JOIN transaction_reporting_dates d ON d.transaction_id = t.id
), keys AS (SELECT DISTINCT normalized_key FROM dated)
SELECT k.normalized_key AS normalized_key,
       n.id AS product_id,
       n.common_name AS common_name,
       COALESCE(
           n.name,
           (SELECT m.display_text FROM receipt_product_memories m WHERE m.normalized_key = k.normalized_key),
           (SELECT d.description FROM dated d WHERE d.normalized_key = k.normalized_key
            ORDER BY d.line_date DESC, d.line_id DESC LIMIT 1)
       ) AS label
FROM keys k
LEFT JOIN product_texts x ON x.normalized_key = k.normalized_key
LEFT JOIN products n ON n.id = x.product_id
ORDER BY label COLLATE NOCASE, k.normalized_key`;

export async function loadJumpData(client: ReportClient, minor: number): Promise<JumpData> {
  const [options, products] = await Promise.all([
    loadOptions(client),
    minor >= 1 ? client.query(productsSql, []) : Promise.resolve({ columns: [] as readonly string[], rows: [] as readonly (readonly unknown[])[] }),
  ]);
  const columnAt = (name: string): number => products.columns.indexOf(name);
  const [keyAt, idAt, commonNameAt, labelAt] = [columnAt("normalized_key"), columnAt("product_id"), columnAt("common_name"), columnAt("label")];
  const byToken = new Map<string, JumpProduct & { readonly texts: string[] }>();
  for (const row of products.rows) {
    const text = String(row[keyAt]);
    const token = typeof row[idAt] === "string" ? row[idAt] : productToken(text);
    const commonName = typeof row[commonNameAt] === "string" ? row[commonNameAt] : null;
    const product = byToken.get(token) ?? { token, name: String(row[labelAt]), commonName, texts: [] };
    product.texts.push(text);
    byToken.set(token, product);
  }

  return {
    accounts: options.accounts,
    categories: options.categories,
    payees: options.payees,
    products: [...byToken.values()],
  };
}

const pages: readonly { readonly view: ViewId; readonly label: MessageKey }[] = [
  { view: "dashboard", label: "nav.dashboard" },
  { view: "accounts", label: "nav.accounts" },
  { view: "transactions", label: "nav.transactions" },
  { view: "review", label: "jump.review" },
  { view: "spending", label: "nav.spending" },
  { view: "income-spending", label: "nav.incomeSpending" },
  { view: "categories", label: "nav.categories" },
  { view: "payees", label: "nav.payees" },
  { view: "flow", label: "nav.flow" },
  { view: "products", label: "nav.products" },
  { view: "data", label: "nav.data" },
];

/** Every entry in group order: pages, accounts, categories, payees, products. */
export function jumpEntries(data: JumpData | undefined, reviewOffered: boolean): readonly JumpEntry[] {
  const shown = pages.filter((page) => page.view !== "review" || reviewOffered);
  const entries: JumpEntry[] = shown.map((page) => ({ key: `v:${page.view}`, group: "pages", name: t(page.label), route: routeTo(page.view) }));
  if (data === undefined) {
    return entries;
  }
  for (const account of data.accounts) {
    entries.push({ key: `a:${account.id}`, group: "accounts", name: account.name, route: routeTo("transactions", { account: account.id }) });
  }
  for (const category of data.categories) {
    entries.push({ key: `c:${category.id}`, group: "categories", name: category.name, route: routeTo("categories", { category: category.id }) });
  }
  for (const payee of data.payees) {
    entries.push({ key: `p:${payee.id}`, group: "payees", name: payee.name, route: routeTo("payees", { payee: payee.id }) });
  }
  for (const { token, name, commonName, texts } of data.products) {
    entries.push({
      key: `r:${token}`,
      group: "products",
      name,
      alsoFoundBy: commonName === null ? texts : [commonName, ...texts],
      route: routeTo("products", { product: token }),
    });
  }

  return entries;
}

/** At most this many entries are listed; typing narrows them. */
export const jumpLimit = 40;

/** The entries whose folded name, or another text that finds them, contains the folded query, in group order. */
export function filterJump(entries: readonly JumpEntry[], query: string): readonly JumpEntry[] {
  const needle = ledgerFold(query.trim());
  const found =
    needle === "" ? entries : entries.filter((entry) => [entry.name, ...(entry.alsoFoundBy ?? [])].some((text) => ledgerFold(text).includes(needle)));

  return found.slice(0, jumpLimit);
}

const groupLabel: Readonly<Record<JumpGroup, MessageKey>> = {
  pages: "jump.group.pages",
  accounts: "jump.group.accounts",
  categories: "jump.group.categories",
  payees: "jump.group.payees",
  products: "jump.group.products",
};

/** The names, cached per client and data revision so the dialog loads once per ingest. */
let cache: { readonly client: ReportClient; readonly revision: number; readonly minor: number; readonly data: Promise<JumpData> } | undefined;

function cachedJumpData(client: ReportClient, revision: number, minor: number): Promise<JumpData> {
  if (cache?.client !== client || cache.revision !== revision || cache.minor !== minor) {
    cache = { client, revision, minor, data: loadJumpData(client, minor) };
  }

  return cache.data;
}

interface Props {
  readonly client: ReportClient;
  readonly revision: number;
  readonly minor: number;
  readonly reviewOffered: boolean;
  readonly onOpen: (route: Route) => void;
  readonly onClose: () => void;
}

export function JumpDialog({ client, revision, minor, reviewOffered, onOpen, onClose }: Props) {
  const [data, setData] = useState<JumpData | undefined>(undefined);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);

  useEffect(() => {
    let live = true;
    cachedJumpData(client, revision, minor).then(
      (loaded) => {
        if (live) {
          setData(loaded);
        }
      },
      () => undefined,
    );

    return () => {
      live = false;
    };
  }, [client, revision, minor]);

  const shown = filterJump(jumpEntries(data, reviewOffered), query);
  const options: Option[] = shown.map((entry) => ({ id: entry.key, label: entry.name, meta: t(groupLabel[entry.group]) }));
  const at = active < shown.length ? active : 0;
  const pick = (entry: JumpEntry | undefined): void => {
    if (entry === undefined) {
      return;
    }
    onClose();
    onOpen(entry.route);
  };

  return (
    <Dialog id="jump" class="jump-dialog" aria-label={t("jump.label")} onClose={onClose}>
      <div class="jump-body">
        <label class="jump-field">
          <Icon name="search" size={18} />
          <span class="visually-hidden">{t("jump.label")}</span>
          <input
            id="jump-search"
            type="text"
            role="combobox"
            autoFocus
            autocomplete="off"
            spellcheck={false}
            aria-expanded="true"
            aria-controls="jump-options"
            aria-autocomplete="list"
            aria-activedescendant={shown.length === 0 ? undefined : optionId("jump-options", at)}
            placeholder={t("jump.placeholder")}
            value={query}
            onInput={(event) => {
              setQuery(event.currentTarget.value);
              setActive(0);
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                setActive(moveActive(at, event.key === "ArrowDown" ? 1 : -1, shown.length));
              } else if (event.key === "Enter") {
                event.preventDefault();
                pick(shown[at]);
              }
            }}
          />
        </label>
        <OptionList
          id="jump-options"
          options={options}
          active={shown.length === 0 ? -1 : at}
          columns={1}
          label={t("jump.label")}
          empty={t("jump.nothing")}
          onPick={(_option, index) => {
            pick(shown[index]);
          }}
        />
      </div>
    </Dialog>
  );
}

/** The sidebar's "Jump to…" capsule; in the rail only its icon shows, named by aria-label. */
export function JumpButton({ onOpen }: { readonly onOpen: () => void }) {
  const hint = isMacPlatform() ? t("jump.keyMac") : t("jump.keyOther");

  return (
    <button type="button" id="jump-open" class="jump-capsule" aria-label={t("jump.open")} title={`${t("jump.open")} (${hint})`} aria-keyshortcuts={isMacPlatform() ? "Meta+K /" : "Control+K /"} onClick={onOpen}>
      <Icon name="search" size={16} />
      <span class="jump-capsule-text">{t("jump.open")}</span>
      <kbd class="jump-capsule-key" aria-hidden="true">
        {hint}
      </kbd>
    </button>
  );
}

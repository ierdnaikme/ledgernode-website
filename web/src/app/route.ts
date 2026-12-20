// The open page lives in the address, after `#/`: `#/<view>` with optional
// query parameters such as `#/payees?payee=<id>`. Parameters hold only ids and fixed keys, never a
// name, an amount, a note or search text (trap T14). `takeSetupToken` (state.ts) consumes `#setup=`
// at boot; a route always starts with `#/`, so the two never collide.
//
// `history.pushState` fires no event (trap T6), so the route is one signal that `openRoute` and a
// `popstate` listener both update. Nothing here sets `location.hash`.
import { signal } from "@preact/signals";

/** Every view the address can name, in no particular order. */
export const viewIds = [
  "dashboard",
  "accounts",
  "transactions",
  "review",
  "spending",
  "income-spending",
  "categories",
  "payees",
  "flow",
  "products",
  "data",
] as const;

export type ViewId = (typeof viewIds)[number];

/** The parameters a route can carry. Each holds an id or a fixed key. */
export type ParamName = "account" | "category" | "payee" | "product" | "month" | "range" | "item";

export type RouteParams = Readonly<Partial<Record<ParamName, string>>>;

export interface Route {
  readonly view: ViewId;
  readonly params: RouteParams;
}

/** The page `#/` and an unknown address open (RD2). */
export const defaultView: ViewId = "dashboard";

/** Which parameters each view reads; any other parameter is dropped. */
const paramsOf: Readonly<Record<ViewId, readonly ParamName[]>> = {
  dashboard: ["month"],
  accounts: ["range"],
  transactions: ["account"],
  review: ["item"],
  spending: ["range", "month"],
  "income-spending": ["range", "month"],
  categories: ["category"],
  payees: ["payee"],
  flow: [],
  products: ["product"],
  data: [],
};

/**
 * What an id may look like: the mirror's ids are UUIDs, a product is named by `productToken`, a
 * month is `YYYY-MM`, and a review item is `<reason>.<transaction id>`. Spaces, punctuation beyond
 * `-_.:` and anything longer than 128 characters are refused, so free text cannot ride along in a
 * parameter.
 */
const idPattern = /^[A-Za-z0-9_.:-]{1,128}$/;

export function isViewId(value: string): value is ViewId {
  return (viewIds as readonly string[]).includes(value);
}

export function routeTo(view: ViewId, params: RouteParams = {}): Route {
  return { view, params };
}

export interface ParsedRoute {
  readonly route: Route;
  /** False when the address had to be corrected (an unknown view, a bad or unknown parameter). */
  readonly exact: boolean;
}

/** Reads a route from `location.hash`. Anything that is not a valid route falls back without an error. */
export function parseRoute(hash: string): ParsedRoute {
  if (hash === "" || hash === "#" || hash === "#/") {
    return { route: routeTo(defaultView), exact: true };
  }
  if (!hash.startsWith("#/")) {
    return { route: routeTo(defaultView), exact: false };
  }
  const body = hash.slice(2);
  const query = body.indexOf("?");
  const name = query < 0 ? body : body.slice(0, query);
  if (!isViewId(name)) {
    return { route: routeTo(defaultView), exact: false };
  }
  const allowed = paramsOf[name];
  const params: Partial<Record<ParamName, string>> = {};
  let exact = true;
  if (query >= 0) {
    const search = new URLSearchParams(body.slice(query + 1));
    for (const [key, value] of search) {
      const param = allowed.find((p) => p === key);
      if (param === undefined || !idPattern.test(value) || params[param] !== undefined) {
        exact = false;
        continue;
      }
      params[param] = value;
    }
  }
  const route = routeTo(name, params);

  return { route, exact: exact && formatRoute(route) === hash };
}

/** Writes a route as an address fragment. Only the view's own parameters, and only valid ids, are written. */
export function formatRoute(route: Route): string {
  if (route.view === defaultView && paramsOf[defaultView].every((param) => route.params[param] === undefined)) {
    return "#/";
  }
  const search = new URLSearchParams();
  for (const param of paramsOf[route.view]) {
    const value = route.params[param];
    if (value !== undefined && idPattern.test(value)) {
      search.set(param, value);
    }
  }
  const text = search.toString();

  return `#/${route.view}${text === "" ? "" : `?${text}`}`;
}

export function sameRoute(a: Route, b: Route): boolean {
  return formatRoute(a) === formatRoute(b);
}

/**
 * A product has no id in the mirror: receipt lines are grouped by `normalized_key`, which is the
 * product's name folded. The address carries this token instead (64-bit FNV-1a of the key, in hex),
 * so the name never reaches the browser's history; the view finds its product by the same token.
 */
export function productToken(normalizedKey: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(normalizedKey)) {
    hash ^= BigInt(byte);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }

  return `p${hash.toString(16).padStart(16, "0")}`;
}

/** The open page. Read it in render; change it only through `openRoute`. */
export const route = signal<Route>(routeTo(defaultView));

let installed = false;

function readLocation(): void {
  const parsed = parseRoute(location.hash);
  if (!parsed.exact && location.hash !== "") {
    history.replaceState(history.state, "", formatRoute(parsed.route));
  }
  route.value = parsed.route;
}

/**
 * Reads the address once and follows Back and Forward from then on. Call it after `takeSetupToken`
 * (main.tsx); calling it again does nothing.
 */
export function installRoute(): void {
  if (installed) {
    return;
  }
  installed = true;
  readLocation();
  window.addEventListener("popstate", readLocation);
}

/**
 * Opens a route: a new history entry (picking a view or an item), or with `replace` the same entry
 * (moving between months, a correction). Opening the route already shown changes nothing.
 */
export function openRoute(next: Route, { replace = false }: { readonly replace?: boolean } = {}): void {
  const address = formatRoute(next);
  if (sameRoute(next, route.value)) {
    return;
  }
  if (replace) {
    history.replaceState(history.state, "", address);
  } else {
    history.pushState(null, "", address);
  }
  route.value = next;
}

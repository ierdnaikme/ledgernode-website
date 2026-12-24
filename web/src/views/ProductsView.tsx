import type { EChartsOption } from "echarts";
import { useEffect, useMemo, useState } from "preact/hooks";
import { ViewHead } from "../app/chrome";
import { Icon } from "../app/icons";
import { openRoute, route, routeTo } from "../app/route";
import { language } from "../i18n/current";
import { formatCount, formatDate, formatMoney } from "../i18n/format";
import { t } from "../i18n/i18n";
import type { Int } from "../reports/columns";
import type { ReportClient } from "../reports/run";
import { Chart } from "./Chart";
import { ChangeChip, type Figure, FigureTiles } from "./Figures";
import { ListDetail } from "./ListDetail";
import { tickMinor } from "./money";
import { activeKey, loadPeriodChoices, type Period, type PeriodChoices, periodLabel, resolvePeriod } from "./period";
import { PeriodPicker } from "./PeriodPicker";
import {
  averagePriceOf,
  chartPrice,
  type Compared,
  comparedPrice,
  comparedPurchases,
  looksEqual,
  type Price,
  priceMinor,
  priceMove,
  type QuantityUnit,
  unitPriceOf,
} from "./productPrices";
import {
  atStore,
  cheapestStore,
  filterProducts,
  findProduct,
  highestPurchase,
  isProductSort,
  loadProductHistory,
  loadProductsList,
  lowestPurchase,
  priceWatch,
  productNamed,
  type ProductFilter,
  productFilters,
  type ProductPurchase,
  type ProductSort,
  productSorts,
  type ProductSummary,
  sortProducts,
  storePrices,
  storesOf,
} from "./productsList";
import { type ChartTheme, useChartTheme } from "./theme";
import { useAsync } from "./useAsync";

/** An amount with the unit it is said for: "€0.43/L"; a price per line has none. */
function withUnit(amountMinor: Int, unit: QuantityUnit | null, currency: string): string {
  const amount = formatMoney(amountMinor, currency, language);

  return unit === null ? amount : t("products.per", { price: amount, unit: t(`products.unit.${unit}`) });
}

function priceText(price: Price, currency: string): string {
  return withUnit(priceMinor(price), price.unit, currency);
}

/** One purchase on the price chart, with its tooltip text. */
interface PricePoint {
  readonly value: [number, number];
  readonly tip: string;
}

function isPricePoint(data: unknown): data is PricePoint {
  return typeof data === "object" && data !== null && "tip" in data && typeof data.tip === "string";
}

/** The stores in the order of their first purchase, each with its chart colour (no store: muted). */
function storeColours(purchases: readonly ProductPurchase[], theme: ChartTheme): ReadonlyMap<string | null, string> {
  const colours = new Map<string | null, string>();
  for (const purchase of purchases) {
    if (colours.has(purchase.storeID)) {
      continue;
    }
    const named = [...colours.keys()].filter((key) => key !== null).length;
    colours.set(purchase.storeID, purchase.storeID === null ? theme.muted : (theme.palette[named % theme.palette.length] ?? theme.text));
  }

  return colours;
}

function storeLabel(store: { readonly storeName: string | null }): string {
  return store.storeName ?? t("products.noStore");
}

/**
 * The price at each compared purchase, oldest first: a thin line through every purchase and a dot per
 * purchase in its store's colour, one series per store.
 */
function priceOption(
  { unit, purchases }: Compared<ProductPurchase>,
  colours: ReadonlyMap<string | null, string>,
  currency: string,
  theme: ChartTheme,
): EChartsOption {
  const axisText = { color: theme.muted };
  const series = [...colours].map(([storeID, colour]) => {
    const points: PricePoint[] = [];
    purchases.forEach((purchase, index) => {
      if (purchase.storeID === storeID) {
        points.push({
          value: [index, chartPrice(comparedPrice(purchase, unit))],
          tip: t("products.historyTooltip", {
            date: formatDate(purchase.date, language),
            store: storeLabel(purchase),
            price: priceText(comparedPrice(purchase, unit), currency),
          }),
        });
      }
    });

    return { type: "scatter" as const, name: storeLabel(purchases.find((purchase) => purchase.storeID === storeID) ?? { storeName: null }), symbolSize: 10, itemStyle: { color: colour }, z: 3, data: points };
  });

  return {
    textStyle: { color: theme.text },
    grid: { left: 8, right: 24, top: 24, bottom: 8, containLabel: true },
    tooltip: {
      trigger: "item",
      renderMode: "richText", // avoid inline style="" HTML tooltip (CSP, T4)
      backgroundColor: theme.surface,
      borderColor: theme.grid,
      textStyle: { color: theme.text },
      formatter: (raw) => {
        const item = Array.isArray(raw) ? raw[0] : raw;

        return isPricePoint(item?.data) ? item.data.tip : "";
      },
    },
    xAxis: {
      type: "category",
      boundaryGap: true,
      data: purchases.map((purchase) => purchase.date),
      axisLine: { lineStyle: { color: theme.grid } },
      axisLabel: { ...axisText, formatter: (value: string) => formatDate(value, language) },
    },
    yAxis: {
      type: "value",
      scale: true, // a price series reads better without forcing zero into view
      splitLine: { lineStyle: { color: theme.grid } },
      axisLabel: { ...axisText, formatter: (value: number) => withUnit(tickMinor(value), unit, currency) },
    },
    series: [
      {
        type: "line",
        silent: true,
        symbol: "none",
        z: 2,
        lineStyle: { color: theme.palette[0] ?? theme.muted, width: 2, opacity: 0.4 },
        data: purchases.map((purchase) => chartPrice(comparedPrice(purchase, unit))),
      },
      ...series,
    ],
  };
}

export function ProductsView({ client, currency, minor }: { readonly client: ReportClient; readonly currency: string; readonly minor: number }) {
  if (minor < 1) {
    // Mirror schema 1.0 carries no receipt tables (spec/mirror.md); the other views still work.
    return (
      <section class="card" id="products-view" aria-labelledby="products-heading">
        <ViewHead id="products-heading" icon="bag" hue="violet">
          {t("products.heading")}
        </ViewHead>
        <p class="banner info" id="products-update">
          {t("products.update")}
        </p>
      </section>
    );
  }

  return <ProductsWithReceipts client={client} currency={currency} />;
}

function ProductsWithReceipts({ client, currency }: { readonly client: ReportClient; readonly currency: string }) {
  const choices = useAsync(() => loadPeriodChoices(client, currency), [client, currency]);
  const ready = choices.status === "ready" ? choices.value : null;

  if (ready === null) {
    return (
      <section class="card" id="products-view" aria-labelledby="products-heading">
        <ViewHead id="products-heading" icon="bag" hue="violet">
          {t("products.heading")}
        </ViewHead>
        {choices.status === "loading" && <p role="status">{t("views.loading")}</p>}
        {choices.status === "error" && <p class="error">{t("views.error")}</p>}
        {choices.status === "ready" && <p id="products-empty">{t("products.noData", { currency })}</p>}
      </section>
    );
  }

  return <ProductsBody client={client} currency={currency} choices={ready} period={resolvePeriod(ready, activeKey(ready, currency))} />;
}

function ProductsBody({
  client,
  currency,
  choices,
  period,
}: {
  readonly client: ReportClient;
  readonly currency: string;
  readonly choices: PeriodChoices;
  readonly period: Period;
}) {
  const { startDate, endDateExclusive } = period;
  const data = useAsync(
    () => loadProductsList(client, currency, { startDate, endDateExclusive }),
    [client, currency, startDate, endDateExclusive],
  );
  const theme = useChartTheme();
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<ProductSort>("amount");
  const [filter, setFilter] = useState<ProductFilter>("all");
  const [chosenStore, setChosenStore] = useState<string | null>(null);
  // The picked product comes from the address (trap T7), named by its token (T14).
  const token = route.value.view === "products" ? (route.value.params.product ?? null) : null;
  const all = data.status === "ready" ? data.value : null;
  const stores = useMemo(() => (all === null ? [] : storesOf(all.purchases)), [all]);
  // A store the period does not have falls back to every store.
  const storeID = stores.some((store) => store.storeID === chosenStore) ? chosenStore : null;
  const loaded = useMemo(() => (all === null ? null : atStore(all, storeID)), [all, storeID]);
  const listed = useMemo(() => (loaded === null || token === null ? null : productNamed(loaded.products, token)), [loaded, token]);
  // A product the period's list does not hold (picked through Jump to, or before a period change)
  // is looked up among every purchase in the currency.
  const lookup = useAsync(
    async () => (token === null || listed !== null ? null : findProduct(client, currency, token)),
    [client, currency, token, listed === null],
  );
  const picked = listed ?? (lookup.status === "ready" ? lookup.value : null);
  const unknown = token !== null && listed === null && lookup.status === "ready" && lookup.value === null;
  // An address from before a text had a product goes on to the product.
  const movedTo = picked !== null && picked.token !== token ? picked.token : null;
  useEffect(() => {
    if (unknown) {
      openRoute(routeTo("products"), { replace: true });
    } else if (movedTo !== null) {
      openRoute(routeTo("products", { product: movedTo }), { replace: true });
    }
  }, [unknown, movedTo]);
  const label = periodLabel(period);
  const storeSelect =
    stores.length > 0 ? (
      <div class="field inline products-store">
        <label for="products-store">{t("products.store")}</label>
        <select
          id="products-store"
          value={storeID ?? ""}
          onChange={(event) => {
            const value = event.currentTarget.value;
            setChosenStore(value === "" ? null : value);
          }}
        >
          <option value="">{t("products.allStores")}</option>
          {stores.map((store) => (
            <option key={store.storeID} value={store.storeID}>
              {store.storeName}
            </option>
          ))}
        </select>
      </div>
    ) : null;
  const shell = (content: preact.ComponentChildren) => (
    <section class="card" id="products-view" aria-labelledby="products-heading">
      <ViewHead
        id="products-heading"
        icon="bag"
        hue="violet"
        actions={
          <>
            {storeSelect}
            <PeriodPicker choices={choices} currency={currency} inline />
          </>
        }
      >
        {t("products.heading")}
      </ViewHead>
      {content}
    </section>
  );

  if (data.status === "loading") {
    return shell(<p role="status">{t("views.loading")}</p>);
  }
  if (data.status === "error" || loaded === null) {
    return shell(<p class="error">{t("views.error")}</p>);
  }
  if (loaded.products.length === 0) {
    return shell(<p id="products-empty">{t("products.empty", { currency, period: label })}</p>);
  }
  const select = (productToken: string): void => {
    openRoute(routeTo("products", { product: productToken }));
  };
  const watch = priceWatch(loaded.products);
  const shown = sortProducts(filterProducts(loaded.products, search, filter), sort).map((product) => ({ ...product, id: product.token }));
  const counts: Readonly<Record<ProductFilter, number>> = {
    all: loaded.products.length,
    up: filterProducts(loaded.products, "", "up").length,
    down: filterProducts(loaded.products, "", "down").length,
  };
  const money = (amount: bigint): string => formatMoney(amount, currency, language);
  const productsText = (count: number): string =>
    count === 1 ? t("products.count.one") : t("products.count.other", { count: formatCount(count, language) });
  const lines = loaded.purchases.length === 1 ? t("products.lines.one") : t("products.lines.other", { count: formatCount(loaded.purchases.length, language) });
  const priceTitle = (product: ProductSummary): string =>
    t("products.changeTitle", {
      first: priceText(product.firstPrice, currency),
      firstDate: formatDate(product.firstDate, language),
      last: priceText(product.lastPrice, currency),
      lastDate: formatDate(product.lastDate, language),
    });
  const listHeader = (
    <div class="list-tools">
      <div class="list-tools-row">
        <div class="list-search">
          <label class="visually-hidden" for="products-search">
            {t("products.search")}
          </label>
          <Icon name="search" size={16} />
          <input
            id="products-search"
            type="search"
            value={search}
            placeholder={t("products.search")}
            onInput={(event) => {
              setSearch(event.currentTarget.value);
            }}
          />
        </div>
        <div class="list-sort">
          <label class="visually-hidden" for="products-sort">
            {t("products.sort")}
          </label>
          <select
            id="products-sort"
            value={sort}
            onChange={(event) => {
              const value = event.currentTarget.value;
              if (isProductSort(value)) {
                setSort(value);
              }
            }}
          >
            {productSorts.map((key) => (
              <option key={key} value={key}>
                {t(`products.sort.${key}`)}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div class="list-filter" role="group" aria-label={t("products.filter")}>
        {productFilters.map((key) => (
          <button
            key={key}
            type="button"
            id={`products-filter-${key}`}
            class="filter-pill"
            aria-pressed={key === filter}
            onClick={() => {
              setFilter(key);
            }}
          >
            {t(`products.filter.${key}`)} <span class="list-filter-count">{counts[key]}</span>
          </button>
        ))}
      </div>
    </div>
  );
  const listFooter = (
    <>
      <span id="products-count">
        {shown.length === loaded.products.length
          ? productsText(loaded.products.length)
          : t("products.countOf", { shown: formatCount(shown.length, language), products: productsText(loaded.products.length) })}
      </span>
      <span class="ld-keys">
        <kbd>↑</kbd> <kbd>↓</kbd> {t("listDetail.toMove")}
      </span>
    </>
  );

  return shell(
    <>
      <p class="summary" id="products-summary">
        {loaded.discountMinor > 0n
          ? t("products.totalDiscounts", {
              amount: money(loaded.totalNetMinor),
              products: productsText(loaded.products.length),
              lines,
              discounts: money(loaded.discountMinor),
            })
          : t("products.total", { amount: money(loaded.totalNetMinor), products: productsText(loaded.products.length), lines })}
      </p>
      <section class="products-watch" id="products-watch" aria-labelledby="products-watch-heading">
        <div class="watch-head">
          <h3 id="products-watch-heading">{t("products.watch")}</h3>
          {watch.length > 0 && <span class="watch-note">{t("products.watchNote")}</span>}
        </div>
        {watch.length === 0 ? (
          <p class="hint" id="products-watch-none">
            {t("products.watchNone")}
          </p>
        ) : (
          <ul class="watch-list">
            {watch.map((product) => (
              <li key={product.token}>
                <button
                  type="button"
                  class="watch-card"
                  data-product-token={product.token}
                  aria-pressed={product.token === token}
                  title={priceTitle(product)}
                  onClick={() => {
                    select(product.token);
                  }}
                >
                  <span class="watch-top">
                    <span class="watch-name">{product.label}</span>
                    <ChangeChip {...priceMove(product.firstPrice, product.lastPrice)} />
                  </span>
                  <span class="watch-prices">{t("products.watchPrices", { first: priceText(product.firstPrice, currency), last: priceText(product.lastPrice, currency) })}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
      <ListDetail
        id="products"
        label={t("products.listHeading")}
        rows={shown}
        picked={token}
        onPick={select}
        listHeader={listHeader}
        listFooter={listFooter}
        renderRow={(product) => {
          const last = priceText(product.lastPrice, currency);
          const bought = product.timesBought === 1 ? t("products.bought.one") : t("products.bought.other", { count: formatCount(product.timesBought, language) });

          return (
            <div class="product-row" data-product-key={product.texts[0]}>
              <span class="pr-main">
                <span class="pr-name">{product.label}</span>
                <span class="pr-meta">
                  {product.timesBought === 1 ? `${bought} · ${last}` : t("products.rowLast", { bought, price: last })}
                </span>
              </span>
              <span class="pr-end">
                <span class="pr-amount">{money(product.totalNetMinor)}</span>
                {product.timesCompared > 1 && <ChangeChip {...priceMove(product.firstPrice, product.lastPrice)} title={priceTitle(product)} />}
              </span>
            </div>
          );
        }}
        empty={<p id="products-no-match">{t("products.noMatch")}</p>}
        placeholder={<p id="products-detail-hint" class="hint">{t("products.pick")}</p>}
        detailLabel={picked === null ? t("products.listHeading") : t("products.historyHeading", { product: picked.label })}
        detail={
          picked === null ? (
            lookup.status === "error" ? <p class="error">{t("views.error")}</p> : <p role="status">{t("views.loading")}</p>
          ) : (
            <ProductDetail client={client} currency={currency} product={picked} theme={theme} />
          )
        }
      />
    </>,
  );
}

/** How many purchases the detail lists before "Show all". */
const purchasesShown = 6;

/**
 * The picked product (R22, P10): its name and category, four price figures, the price at each
 * purchase coloured by store with the cheapest store in a banner, and its purchases. All time,
 * whatever the period, as the price history before it. Prices are those of the purchases that can be
 * compared; what was spent and the table cover every purchase. With one price to show there is a
 * sentence instead of the chart.
 */
function ProductDetail(props: {
  readonly client: ReportClient;
  readonly currency: string;
  readonly product: ProductSummary;
  readonly theme: ChartTheme;
}) {
  const { client, currency, product, theme } = props;
  const loaded = useAsync(() => loadProductHistory(client, currency, product), [client, currency, product.token]);
  const purchases = loaded.status === "ready" ? loaded.value : null;
  const compared = useMemo(() => comparedPurchases(purchases ?? []), [purchases]);
  const colours = useMemo(() => storeColours(compared.purchases, theme), [compared, theme]);
  const option = useMemo(
    () => (compared.purchases.length > 1 ? priceOption(compared, colours, currency, theme) : null),
    [compared, colours, currency, theme],
  );
  const [showAll, setShowAll] = useState(false);
  const first = purchases?.[0];
  const latest = purchases?.[purchases.length - 1];
  const last = compared.purchases[compared.purchases.length - 1];
  const category = latest?.categoryName ?? null;
  const heading = (
    <div class="pdt-title">
      <h3 id="product-detail-heading">{product.label}</h3>
      {category !== null && (
        <span class="pdt-badge" id="product-category">
          {category}
        </span>
      )}
    </div>
  );

  if (loaded.status === "loading") {
    return (
      <section id="product-detail" aria-labelledby="product-detail-heading">
        {heading}
        <p role="status">{t("views.loading")}</p>
      </section>
    );
  }
  const average = averagePriceOf(compared);
  if (purchases === null || first === undefined || latest === undefined || last === undefined || average === null) {
    return (
      <section id="product-detail" aria-labelledby="product-detail-heading">
        {heading}
        <p class="error">{t("views.error")}</p>
      </section>
    );
  }

  const money = (amount: Int): string => formatMoney(amount, currency, language);
  const price = (purchase: ProductPurchase): string => priceText(comparedPrice(purchase, compared.unit), currency);
  const place = (purchase: ProductPurchase): string =>
    purchase.storeName === null
      ? formatDate(purchase.date, language)
      : t("products.detail.place", { date: formatDate(purchase.date, language), store: purchase.storeName });
  const once = purchases.length === 1;
  const stores = storePrices(compared);
  const cheapest = cheapestStore(stores);
  const next = cheapest === null ? null : (stores.find((store) => store.storeID !== null && store.storeID !== cheapest.storeID) ?? null);
  const lowest = lowestPurchase(compared) ?? last;
  const highest = highestPurchase(compared) ?? last;
  const spent = purchases.reduce((sum, purchase) => sum + BigInt(purchase.netMinor), 0n);
  const storeCount = storesOf(purchases).length;
  const about = once
    ? `${t("products.detail.aboutOnce", { date: formatDate(latest.date, language) })}${latest.storeName === null ? "" : ` · ${latest.storeName}`}`
    : t("products.detail.about", {
        count: formatCount(purchases.length, language),
        stores: storeCount === 1 ? t("products.detail.stores.one") : t("products.detail.stores.other", { count: formatCount(storeCount, language) }),
        date: formatDate(first.date, language),
      });
  const onePrice: Figure = { id: "product-price", label: t("products.detail.price"), value: price(last), note: place(last) };
  const spentFigure: Figure = { id: "product-spent", label: t("products.detail.spent"), value: money(spent) };
  const figures: Figure[] = once && compared.unit === null
    ? [onePrice] // it is also what was spent
    : option === null
      ? [onePrice, spentFigure]
      : [
          { id: "product-last", label: t("products.detail.last"), value: price(last), note: place(last) },
          { id: "product-lowest", label: t("products.detail.lowest"), value: price(lowest), note: place(lowest) },
          { id: "product-highest", label: t("products.detail.highest"), value: price(highest), note: place(highest) },
          { ...spentFigure, note: t("products.detail.spentNote", { price: priceText(average, currency) }) },
        ];
  const counts = { known: formatCount(compared.purchases.length, language), count: formatCount(purchases.length, language) };
  // Which purchases the prices are about, unless they are about all of them and per line, as they
  // always were.
  const comparedText = once
    ? null
    : compared.unit !== null
      ? t("products.detail.known", { ...counts, unit: t(`products.unit.${compared.unit}`) })
      : compared.purchases.length < purchases.length
        ? t("products.detail.sameText", { ...counts, text: last.description })
        : null;
  const hasUnitPrices = purchases.some((purchase) => purchase.quantity !== null);
  const unitPriceText = (purchase: ProductPurchase): string => {
    const own = unitPriceOf(purchase);

    return own === null ? "—" : priceText(own, currency);
  };
  const newestFirst = [...purchases].reverse();
  const listed = showAll ? newestFirst : newestFirst.slice(0, purchasesShown);

  return (
    <section id="product-detail" class="product-detail" aria-labelledby="product-detail-heading">
      <div class="pdt-head">
        {heading}
        <p class="pd-about" id="product-about">
          {about}
        </p>
      </div>
      <FigureTiles id="product-figures" figures={figures} />
      {comparedText !== null && (
        <p class="hint" id="product-compared">
          {comparedText}
        </p>
      )}
      {option === null ? (
        <p class="hint" id="product-once">
          {once ? t("products.detail.once") : t("products.detail.onePrice")}
        </p>
      ) : (
        <div class="cd-bars">
          <div class="cd-bars-head">
            <span>{compared.unit === null ? t("products.chartHead") : t("products.chartHeadUnit")}</span>
            <ul class="product-stores" id="product-stores" aria-label={t("products.stores")}>
              {stores.map((store) => (
                <li key={store.storeID ?? ""} data-store-id={store.storeID ?? ""}>
                  <span class="share-dot" style={{ background: colours.get(store.storeID) ?? theme.muted }} aria-hidden="true" />
                  <span class="ps-name">{storeLabel(store)}</span>
                  <span class="ps-price">{t("products.storeAverage", { price: priceText(store.average, currency) })}</span>
                </li>
              ))}
            </ul>
          </div>
          <Chart id="products-history-chart" option={option} label={t(compared.unit === null ? "products.historyLabel" : "products.historyLabelUnit", { product: product.label, currency })} />
          {cheapest !== null && next !== null && (
            <p class="pdt-cheapest" id="product-cheapest">
              {looksEqual(cheapest.average, next.average)
                ? t("products.cheapestSame", { store: storeLabel(cheapest), next: storeLabel(next), price: priceText(cheapest.average, currency) })
                : t("products.cheapestBanner", {
                    store: storeLabel(cheapest),
                    price: priceText(cheapest.average, currency),
                    diff: withUnit(priceMinor(next.average) - priceMinor(cheapest.average), compared.unit, currency),
                    next: storeLabel(next),
                  })}
            </p>
          )}
        </div>
      )}
      <div class="pd-latest">
        <div class="table-wrap">
          <table id="products-occurrences" class="cd-table">
            <caption>{t("products.purchasesHeading")}</caption>
            <thead>
              <tr>
                <th scope="col">{t("products.date")}</th>
                <th scope="col">{t("products.store")}</th>
                <th scope="col" class="number">
                  {t("products.gross")}
                </th>
                <th scope="col" class="number">
                  {t("products.discount")}
                </th>
                <th scope="col" class="number">
                  {t("products.paid")}
                </th>
                {hasUnitPrices && (
                  <th scope="col" class="number">
                    {t("products.unitPrice")}
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {listed.map((purchase) => (
                <tr key={purchase.lineID}>
                  <td class="nowrap cd-date">{formatDate(purchase.date, language)}</td>
                  <td>{storeLabel(purchase)}</td>
                  <td class="number nowrap">{money(purchase.grossMinor)}</td>
                  <td class={BigInt(purchase.discountMinor) > 0n ? "number nowrap pdt-discount" : "number nowrap muted"}>
                    {BigInt(purchase.discountMinor) > 0n ? `−${money(purchase.discountMinor)}` : "—"}
                  </td>
                  <td class="number nowrap pd-amount">{money(purchase.netMinor)}</td>
                  {hasUnitPrices && <td class={unitPriceOf(purchase) === null ? "number nowrap muted" : "number nowrap"}>{unitPriceText(purchase)}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {purchases.length > purchasesShown && (
          <button
            type="button"
            class="pdt-more"
            id="products-show-all"
            aria-expanded={showAll}
            onClick={() => {
              setShowAll(!showAll);
            }}
          >
            {showAll ? t("products.showFewer", { count: formatCount(purchasesShown, language) }) : t("products.showAll", { count: formatCount(purchases.length, language) })}
          </button>
        )}
      </div>
    </section>
  );
}

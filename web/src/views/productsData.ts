// Data for the Products view (D8): receipt lines grouped by product for a period, from ln-web's
// own `topProducts` report. Not ported from Swift.
import type { Int } from "../reports/columns";
import type { TopProduct } from "../reports/registry";
import type { ReportClient } from "../reports/run";
import { runReport } from "../reports/run";

/** How many products the chart and the button list show. */
export const chartProductLimit = 15;

/** More products than any period can have; the summary counts all of them. */
const allProducts = 1_000_000;

export interface ProductsPeriod {
  /** Every product with receipt lines in the period, largest total first. */
  readonly products: readonly TopProduct[];
  /** The `chartProductLimit` largest, for the chart and the list. */
  readonly top: readonly TopProduct[];
  /** Sum of net over all the period's receipt lines. */
  readonly totalMinor: Int;
}

/** `null` when the currency and period have no receipt lines. */
export async function loadProducts(
  client: ReportClient,
  currency: string,
  period: { readonly startDate: string; readonly endDateExclusive: string },
): Promise<ProductsPeriod | null> {
  const products = await runReport(client, "topProducts", { ...period, currency, limit: allProducts });
  if (products.length === 0) {
    return null;
  }
  const totalMinor = products.reduce<bigint>((sum, product) => sum + BigInt(product.totalNetMinor), 0n);

  return { products, top: products.slice(0, chartProductLimit), totalMinor };
}

import { init } from "echarts";
import type { BarSeriesOption, ECharts, EChartsOption, XAXisComponentOption, YAXisComponentOption } from "echarts";
import { useEffect, useRef } from "preact/hooks";

/** The series id of the picked-month band; a tooltip formatter leaves it out. */
export const pickedBandID = "picked-band";

/**
 * The soft band behind the picked category of a bar chart: a bar as wide as the category, on a
 * hidden second category axis and a hidden 0 to 1 value axis, so it spans exactly that category and
 * the plot's full height whatever the other bars do. (A `markArea` from a category to itself spanned
 * from that category to the next one's centre, or was not drawn at all, R32.) Its axes are the
 * chart's second ones: add them after the chart's own.
 */
export function pickedBand(
  categories: readonly string[],
  picked: string,
  color: string,
  radius: number | number[],
): { readonly xAxis: XAXisComponentOption; readonly yAxis: YAXisComponentOption; readonly series: BarSeriesOption } {
  return {
    xAxis: { type: "category", data: [...categories], show: false },
    yAxis: { type: "value", min: 0, max: 1, show: false },
    series: {
      type: "bar",
      id: pickedBandID,
      xAxisIndex: 1,
      yAxisIndex: 1,
      barWidth: "100%",
      silent: true,
      z: 1,
      tooltip: { show: false },
      emphasis: { disabled: true },
      itemStyle: { color, borderRadius: radius },
      data: categories.map((category) => (category === picked ? 1 : null)),
    },
  };
}

interface Props {
  /** Memoize it: the chart is updated whenever the identity changes. */
  readonly option: EChartsOption;
  /** The accessible name of the chart. */
  readonly label: string;
  readonly id?: string;
  /** Called with the ECharts click event params. May change identity freely. */
  readonly onClick?: (params: ChartClick) => void;
}

/** The part of ECharts' click event params the views use. */
export interface ChartClick {
  readonly name?: string;
  readonly data?: unknown;
}

/**
 * ECharts on the canvas renderer. Every option must use `tooltip.renderMode: "richText"` (or no
 * tooltip): the default HTML tooltip writes inline `style=""` markup, which the CSP forbids.
 */
export function Chart({ option, label, id, onClick }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const chart = useRef<ECharts | null>(null);
  const click = useRef(onClick);
  click.current = onClick;

  useEffect(() => {
    const element = host.current;
    if (element === null) {
      return undefined;
    }
    const instance = init(element, null, { renderer: "canvas" });
    chart.current = instance;
    instance.on("click", (params) => {
      click.current?.(params as ChartClick);
    });
    const observer = new ResizeObserver(() => {
      instance.resize();
    });
    observer.observe(element);

    return () => {
      observer.disconnect();
      instance.dispose();
      chart.current = null;
    };
  }, []);

  useEffect(() => {
    chart.current?.setOption(option, { notMerge: true });
  }, [option]);

  return <div class="chart" id={id} ref={host} role="img" aria-label={label} />;
}

/*
 * Aeppchen charts and light or dark mode. Load it in the head, so that the page does not flash in the wrong mode.
 * Charts need chart.umd.min.js, loaded before the first call.
 *
 *   aeppchen.chart("sales", {
 *     type: "line",                                    // line, area or bar
 *     labels: ["Jan", "Feb"],
 *     series: [{ name: "North", values: [10, 12] }],   // at most 8; colours follow this order
 *     format: (n) => aeppchen.money(n, "EUR"),         // optional
 *     stacked: false, horizontal: false,               // optional, bars only
 *     // To filter, pass null values for hidden series instead of removing them, so colours stay the same.
 *   });
 *
 * "sales" is the id of an empty <div>. Calling it again for the same id replaces the chart.
 * It adds a tooltip, a legend for several series, a data table, and follows light and dark mode.
 *
 * The page follows the visitor's system setting. To force a mode, write data-bs-theme="light" on the html element.
 */
(() => {
  "use strict";
  // Validated for colour-blind readers in this order. Do not reorder.
  const PALETTE = {
    light: ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647"],
    dark: ["#338ced", "#e76624", "#00a888", "#d28e05", "#e24d8b", "#0aac23", "#9887ef", "#eb6263"],
  };
  const INK = {
    light: { surface: "#ffffff", ink: "#212529", ink2: "#666d74", line: "#dee2e6" },
    dark: { surface: "#212529", ink: "#dee2e6", ink2: "#a3a9af", line: "#495057" },
  };
  const system = matchMedia("(prefers-color-scheme: dark)");
  const root = document.documentElement;
  const mode = () => (root.dataset.bsTheme === "dark" ? "dark" : "light");
  const followSystem = () => { root.dataset.bsTheme = system.matches ? "dark" : "light"; };
  if (!root.dataset.bsTheme) {
    followSystem();
    system.addEventListener("change", followSystem);
  }

  const number = (n) => Number(n).toLocaleString(undefined, { maximumFractionDigits: 2 });
  const compact = (n) => Number(n).toLocaleString(undefined, { notation: Math.abs(n) >= 10000 ? "compact" : "standard" });
  const money = (n, currency) =>
    Number(n).toLocaleString(undefined, { style: "currency", currency, maximumFractionDigits: 0 });

  const element = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  // A series without values keeps its colour slot but is left out of the legend and table.
  const hasData = (s) => s.values.some((v) => v != null);

  function dataTable({ labels, series: all, format }) {
    const series = all.filter(hasData);
    const details = element("details", "ae-data");
    const scroll = element("div", "table-responsive");
    const table = element("table", "table table-sm mb-0");
    const head = table.createTHead().insertRow();
    head.append(element("th", "", ""), ...series.map((s) => element("th", "ae-num", s.name)));
    const body = table.createTBody();
    labels.forEach((label, i) => {
      const row = body.insertRow();
      row.append(element("th", "", label), ...series.map((s) => element("td", "ae-num", s.values[i] == null ? "–" : format(s.values[i]))));
    });
    scroll.append(table);
    details.append(element("summary", "", "Show data"), scroll);
    return details;
  }

  function config({ type, labels, series, format, stacked, horizontal }) {
    const colors = PALETTE[mode()];
    const { surface, ink, ink2, line } = INK[mode()];
    const isBar = type === "bar";
    const datasets = series.map((s, i) => ({
      label: s.name,
      data: s.values,
      backgroundColor: isBar ? colors[i] : `${colors[i]}1a`,
      ...(isBar
        ? {
            maxBarThickness: 24,
            borderRadius: stacked && i < series.length - 1 ? 0 : 4,
            borderColor: surface,
            borderWidth: stacked && i > 0 ? (horizontal ? { left: 2 } : { bottom: 2 }) : 0,
            borderSkipped: stacked ? false : "start",
          }
        : {
            borderColor: colors[i], borderWidth: 2, borderJoinStyle: "round", borderCapStyle: "round",
            fill: type === "area" ? "origin" : false,
            pointRadius: labels.length === 1 ? 4 : 0, pointHoverRadius: 5,
            pointBackgroundColor: colors[i], pointHoverBorderColor: surface, pointHoverBorderWidth: 2,
          }),
    }));
    // Counts: no steps of 0.2 tasks.
    const whole = series.every((s) => s.values.every((v) => v == null || Number.isInteger(v)));
    const values = { beginAtZero: isBar || type === "area", stacked, grid: { color: line }, border: { display: false }, ticks: { color: ink2, maxTicksLimit: 6, callback: compact, ...(whole && { precision: 0 }) } };
    const names = { stacked, grid: { display: false }, border: { color: line }, ticks: { color: ink2, maxRotation: 0, autoSkipPadding: 16 } };
    return {
      type: isBar ? "bar" : "line",
      data: { labels, datasets },
      options: {
        responsive: true, maintainAspectRatio: false, animation: false,
        indexAxis: horizontal ? "y" : "x",
        interaction: { mode: "index", intersect: false, axis: horizontal ? "y" : "x" },
        scales: horizontal ? { x: values, y: names } : { x: names, y: values },
        plugins: {
          legend: {
            display: series.length > 1, position: "top", align: "start",
            labels: { color: ink, boxWidth: 10, boxHeight: 10, useBorderRadius: true, borderRadius: 2,
              // Solid keys: a line chart's own fill is too faint to identify it.
              generateLabels: (chart) => chart.data.datasets.map((d, i) => ({
                text: d.label, fillStyle: colors[i], strokeStyle: colors[i], fontColor: ink, lineWidth: 0,
                hidden: !chart.isDatasetVisible(i), datasetIndex: i, borderRadius: 2,
              })).filter((key) => hasData(series[key.datasetIndex])) },
          },
          tooltip: {
            backgroundColor: surface, titleColor: ink, bodyColor: ink, borderColor: line, borderWidth: 1, padding: 10, boxPadding: 4,
            callbacks: {
              label: (item) => ` ${item.dataset.label}: ${format(item.raw)}`,
              labelColor: (item) => ({ backgroundColor: colors[item.datasetIndex], borderColor: colors[item.datasetIndex], borderRadius: 2 }),
            },
          },
        },
      },
    };
  }

  const charts = new Map();

  function chart(id, options) {
    const host = document.getElementById(id);
    if (!host) throw new Error(`aeppchen.chart: there is no element with id "${id}"`);
    const settings = { type: "line", stacked: false, horizontal: false, format: number, ...options };
    if (!["line", "area", "bar"].includes(settings.type)) throw new Error(`aeppchen.chart: unknown type "${settings.type}"`);
    if (!settings.series?.length || settings.series.length > 8) throw new Error("aeppchen.chart: use 1 to 8 series, and group the rest as Other");

    const wasOpen = Boolean(host.querySelector("details[open]"));
    charts.get(id)?.instance.destroy();
    const box = element("div", "ae-chart");
    const canvas = element("canvas");
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-label", `${settings.type} chart of ${settings.series.map((s) => s.name).join(", ")}. The data is in the table below.`);
    box.append(canvas);
    const table = dataTable(settings);
    table.open = wasOpen;
    host.replaceChildren(box, table);
    Chart.defaults.font.family = getComputedStyle(document.body).fontFamily;
    const instance = new Chart(canvas, config(settings));
    charts.set(id, { instance, options });
    return instance;
  }

  const redraw = () => { for (const [id, { options }] of [...charts]) if (document.getElementById(id)) chart(id, options); };
  new MutationObserver(redraw).observe(root, { attributes: true, attributeFilter: ["data-bs-theme"] });

  window.aeppchen = { chart, number, compact, money };
})();

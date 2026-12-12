/**
 * STOCX Analytics Charting Layer (Chart.js v4)
 * Manages 2D vector charts with an explicit instance registry, clean disposal,
 * white-background PNG export, and STOCX enterprise visual styling.
 */

const FONT_FAMILY =
  '"Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';

const COLORS = {
  ink: "#0F172A",
  slate700: "#334155",
  slate600: "#475569",
  slate500: "#64748B",
  slate300: "#CBD5E1",
  grid: "#F1F5F9",
  white: "#FFFFFF",
  inStock: "#16A34A",
  lowStock: "#D97706",
  outOfStock: "#DC2626",
};

const EXPORT_SLUGS = {
  purchaseTrend: "purchase-spend-trend",
  stockHealth: "stock-health-distribution",
  categoryValuation: "category-valuation",
  supplierPerformance: "supplier-procurement-spend",
};

const EXPORT_TITLES = {
  purchaseTrend: "Purchase Spend & Volume Trend",
  stockHealth: "Stock Health Distribution",
  categoryValuation: "Inventory Valuation by Category",
  supplierPerformance: "Procurement Spend by Supplier",
};

const currencyExactFmt = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const numberFmt = new Intl.NumberFormat("en-US");

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatCompactCurrency(value) {
  const num = Number(value) || 0;
  const abs = Math.abs(num);
  if (abs >= 1_000_000) {
    const scaled = num / 1_000_000;
    return `$${scaled % 1 === 0 ? scaled.toFixed(0) : scaled.toFixed(1)}M`;
  }
  if (abs >= 1_000) {
    const scaled = num / 1_000;
    return `$${scaled % 1 === 0 ? scaled.toFixed(0) : scaled.toFixed(1)}k`;
  }
  return `$${Math.round(num)}`;
}

function formatPeriodLabel(isoDate, includeYear = false) {
  if (!isoDate || typeof isoDate !== "string") return "";
  const parts = isoDate.split("-");
  if (parts.length !== 3) return isoDate;
  const dateObj = new Date(
    Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]))
  );
  if (Number.isNaN(dateObj.getTime())) return isoDate;
  const opts = includeYear
    ? { month: "short", day: "numeric", year: "2-digit", timeZone: "UTC" }
    : { month: "short", day: "numeric", timeZone: "UTC" };
  return dateObj.toLocaleDateString("en-US", opts);
}

const whiteBackgroundPlugin = {
  id: "stocxWhiteBg",
  beforeDraw(chart) {
    const { ctx, width, height } = chart;
    ctx.save();
    ctx.globalCompositeOperation = "destination-over";
    ctx.fillStyle = COLORS.white;
    ctx.fillRect(0, 0, width, height);
    ctx.restore();
  },
};

const doughnutCenterPlugin = {
  id: "stocxDoughnutCenter",
  afterDraw(chart) {
    const centerOpts = chart.options?.plugins?.stocxDoughnutCenter;
    if (!centerOpts || !centerOpts.display) return;
    const meta = chart.getDatasetMeta(0);
    if (!meta || !meta.data || !meta.data.length) return;
    const { x, y } = meta.data[0];
    const { ctx } = chart;
    ctx.save();
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = COLORS.ink;
    ctx.font = `600 26px ${FONT_FAMILY}`;
    ctx.fillText(String(centerOpts.total ?? 0), x, y - 9);
    ctx.fillStyle = COLORS.slate500;
    ctx.font = `500 13px ${FONT_FAMILY}`;
    ctx.fillText(centerOpts.label || "SKUs", x, y + 14);
    ctx.restore();
  },
};

export class AnalyticsCharts {
  constructor(dom) {
    this.dom = dom;
    this.instances = new Map();
    this.reducedMotion = window.matchMedia(
      "(prefers-reduced-motion: reduce)"
    ).matches;
  }

  _getChartCtor() {
    return typeof window !== "undefined" && typeof window.Chart === "function"
      ? window.Chart
      : null;
  }

  _animationConfig() {
    return this.reducedMotion ? false : { duration: 220, easing: "easeOutQuart" };
  }

  _tooltipDefaults() {
    return {
      backgroundColor: COLORS.ink,
      titleColor: COLORS.white,
      bodyColor: "#E2E8F0",
      borderColor: "#1E293B",
      borderWidth: 1,
      cornerRadius: 8,
      padding: 10,
      displayColors: false,
      titleFont: {
        family: FONT_FAMILY,
        size: 13,
        weight: "600",
      },
      bodyFont: {
        family: FONT_FAMILY,
        size: 13,
        weight: "400",
      },
      titleMarginBottom: 6,
      bodySpacing: 4,
    };
  }

  destroyChart(key) {
    const existing = this.instances.get(key);
    if (existing) {
      existing.destroy();
      this.instances.delete(key);
    }
    const canvas = this.dom.canvases?.[key];
    const ChartCtor = this._getChartCtor();
    if (canvas && ChartCtor && typeof ChartCtor.getChart === "function") {
      const registered = ChartCtor.getChart(canvas);
      if (registered) {
        registered.destroy();
      }
    }
  }

  destroyAll() {
    for (const key of Array.from(this.instances.keys())) {
      this.destroyChart(key);
    }
  }

  resizeAll() {
    for (const chart of this.instances.values()) {
      chart.resize();
    }
  }

  _mountChart(key, canvas, config) {
    const ChartCtor = this._getChartCtor();
    this.destroyChart(key);
    if (!ChartCtor || !canvas) return null;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    const chart = new ChartCtor(ctx, config);
    this.instances.set(key, chart);
    return chart;
  }

  _setEmptyState(key, isEmpty, message = "") {
    const canvas = this.dom.canvases[key];
    const emptyEl = this.dom.empties[key];
    const wrapperEl = this.dom.wrappers?.[key];

    if (isEmpty) {
      this.destroyChart(key);
      if (wrapperEl) {
        wrapperEl.hidden = true;
      } else if (canvas) {
        canvas.hidden = true;
      }
      if (emptyEl) {
        emptyEl.textContent = message;
        emptyEl.hidden = false;
      }
      if (key === "stockHealth" && this.dom.stockHealthLegend) {
        this.dom.stockHealthLegend.innerHTML = "";
      }
    } else {
      if (wrapperEl) {
        wrapperEl.hidden = false;
      } else if (canvas) {
        canvas.hidden = false;
      }
      if (emptyEl) {
        emptyEl.hidden = true;
      }
    }
  }

  render(data, _query = {}) {
    const availability = {
      purchaseTrend: false,
      stockHealth: false,
      categoryValuation: false,
      supplierPerformance: false,
    };

    if (!this._getChartCtor()) {
      const fallback = "Chart library unavailable. Check network connectivity.";
      this._setEmptyState("purchaseTrend", true, fallback);
      this._setEmptyState("stockHealth", true, fallback);
      this._setEmptyState("categoryValuation", true, fallback);
      this._setEmptyState("supplierPerformance", true, fallback);
      return availability;
    }

    availability.purchaseTrend = this._renderPurchaseTrend(
      data?.purchase_trend || []
    );
    availability.stockHealth = this._renderStockHealth(
      data?.status_breakdown || null
    );
    availability.categoryValuation = this._renderCategoryValuation(
      data?.category_valuation || []
    );
    availability.supplierPerformance = this._renderSupplierPerformance(
      data?.supplier_performance || []
    );

    return availability;
  }

  _renderPurchaseTrend(points) {
    if (!Array.isArray(points) || points.length === 0) {
      this._setEmptyState(
        "purchaseTrend",
        true,
        "No purchase records in this period."
      );
      return false;
    }

    this._setEmptyState("purchaseTrend", false);
    const canvas = this.dom.canvases.purchaseTrend;

    const years = new Set(points.map((p) => String(p.period).slice(0, 4)));
    const includeYear = years.size > 1;
    const labels = points.map((p) => formatPeriodLabel(p.period, includeYear));
    const spends = points.map((p) => Number(p.total_spend) || 0);

    this._mountChart("purchaseTrend", canvas, {
      type: "line",
      data: {
        labels,
        datasets: [
          {
            label: "Purchase Spend",
            data: spends,
            borderColor: COLORS.ink,
            borderWidth: 2,
            tension: 0.22,
            fill: true,
            backgroundColor: (context) => {
              const { chart } = context;
              const { ctx, chartArea } = chart;
              if (!chartArea) return "rgba(15, 23, 42, 0.08)";
              const gradient = ctx.createLinearGradient(
                0,
                chartArea.top,
                0,
                chartArea.bottom
              );
              gradient.addColorStop(0, "rgba(15, 23, 42, 0.11)");
              gradient.addColorStop(1, "rgba(15, 23, 42, 0.0)");
              return gradient;
            },
            pointRadius: 3.5,
            pointHoverRadius: 5.5,
            pointBackgroundColor: COLORS.white,
            pointBorderColor: COLORS.ink,
            pointBorderWidth: 2,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: this._animationConfig(),
        interaction: {
          mode: "index",
          intersect: false,
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            ...this._tooltipDefaults(),
            callbacks: {
              title: (items) => {
                const idx = items[0]?.dataIndex ?? 0;
                const pt = points[idx];
                return pt ? formatPeriodLabel(pt.period, true) : "";
              },
              label: (ctx) => {
                const pt = points[ctx.dataIndex];
                if (!pt) return "";
                return [
                  `Spend: ${currencyExactFmt.format(pt.total_spend)}`,
                  `Volume: ${numberFmt.format(pt.total_units)} units`,
                  `Orders: ${numberFmt.format(pt.order_count)}`,
                ];
              },
            },
          },
        },
        scales: {
          x: {
            grid: { display: false },
            border: { display: false },
            ticks: {
              color: COLORS.slate500,
              font: { family: FONT_FAMILY, size: 12 },
              maxRotation: 0,
              autoSkipPadding: 14,
            },
          },
          y: {
            beginAtZero: true,
            border: { display: false },
            grid: {
              color: COLORS.grid,
            },
            ticks: {
              color: COLORS.slate500,
              font: { family: FONT_FAMILY, size: 12 },
              maxTicksLimit: 5,
              callback: (value) => formatCompactCurrency(value),
            },
          },
        },
      },
      plugins: [whiteBackgroundPlugin],
    });

    return true;
  }

  _renderStockHealth(breakdown) {
    const inBucket = breakdown?.in_stock || { count: 0, units: 0 };
    const lowBucket = breakdown?.low_stock || { count: 0, units: 0 };
    const outBucket = breakdown?.out_of_stock || { count: 0, units: 0 };
    const totalSkus = inBucket.count + lowBucket.count + outBucket.count;

    if (totalSkus === 0) {
      this._setEmptyState(
        "stockHealth",
        true,
        "No products match the current filter."
      );
      return false;
    }

    this._setEmptyState("stockHealth", false);
    const canvas = this.dom.canvases.stockHealth;

    const segments = [
      {
        label: "In Stock",
        count: inBucket.count,
        units: inBucket.units,
        color: COLORS.inStock,
      },
      {
        label: "Low Stock",
        count: lowBucket.count,
        units: lowBucket.units,
        color: COLORS.lowStock,
      },
      {
        label: "Out of Stock",
        count: outBucket.count,
        units: outBucket.units,
        color: COLORS.outOfStock,
      },
    ];

    this._mountChart("stockHealth", canvas, {
      type: "doughnut",
      data: {
        labels: segments.map((s) => s.label),
        datasets: [
          {
            data: segments.map((s) => s.count),
            backgroundColor: segments.map((s) => s.color),
            borderColor: COLORS.white,
            borderWidth: 2,
            hoverOffset: 4,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        cutout: "74%",
        animation: this._animationConfig(),
        plugins: {
          legend: { display: false },
          stocxDoughnutCenter: {
            display: true,
            total: numberFmt.format(totalSkus),
            label: totalSkus === 1 ? "SKU" : "SKUs",
          },
          tooltip: {
            ...this._tooltipDefaults(),
            callbacks: {
              title: (items) => items[0]?.label || "",
              label: (ctx) => {
                const seg = segments[ctx.dataIndex];
                if (!seg) return "";
                const pct = ((seg.count / totalSkus) * 100).toFixed(1);
                return [
                  `Products: ${numberFmt.format(seg.count)} (${pct}%)`,
                  `Total units: ${numberFmt.format(seg.units)}`,
                ];
              },
            },
          },
        },
      },
      plugins: [whiteBackgroundPlugin, doughnutCenterPlugin],
    });

    if (this.dom.stockHealthLegend) {
      this.dom.stockHealthLegend.innerHTML = segments
        .map((seg) => {
          const pct = ((seg.count / totalSkus) * 100).toFixed(1);
          const skuWord = seg.count === 1 ? "SKU" : "SKUs";
          return `
            <div class="doughnut-legend-row">
              <div class="doughnut-legend-left">
                <span class="doughnut-legend-dot" style="background-color: ${seg.color}" aria-hidden="true"></span>
                <span class="doughnut-legend-label">${escapeHtml(seg.label)}</span>
              </div>
              <div class="doughnut-legend-metrics tabular-nums">
                <span class="doughnut-legend-count">${numberFmt.format(seg.count)} ${skuWord}</span>
                <span class="doughnut-legend-pct">${pct}%</span>
              </div>
            </div>
          `;
        })
        .join("");
    }

    return true;
  }

  _renderCategoryValuation(rows) {
    if (!Array.isArray(rows) || rows.length === 0) {
      this._setEmptyState(
        "categoryValuation",
        true,
        "No inventory valuation data for this selection."
      );
      return false;
    }

    this._setEmptyState("categoryValuation", false);
    const canvas = this.dom.canvases.categoryValuation;
    const labels = rows.map((r) => r.category);
    const values = rows.map((r) => Number(r.total_value) || 0);
    const barColors = rows.map((_, idx) =>
      idx === 0 ? COLORS.ink : COLORS.slate700
    );

    this._mountChart("categoryValuation", canvas, {
      type: "bar",
      data: {
        labels,
        datasets: [
          {
            label: "Inventory Value",
            data: values,
            backgroundColor: barColors,
            hoverBackgroundColor: COLORS.ink,
            borderRadius: 4,
            borderSkipped: false,
            maxBarThickness: 22,
          },
        ],
      },
      options: {
        indexAxis: "y",
        responsive: true,
        maintainAspectRatio: false,
        animation: this._animationConfig(),
        plugins: {
          legend: { display: false },
          tooltip: {
            ...this._tooltipDefaults(),
            callbacks: {
              title: (items) => items[0]?.label || "",
              label: (ctx) => {
                const row = rows[ctx.dataIndex];
                if (!row) return "";
                return [
                  `Value: ${currencyExactFmt.format(row.total_value)}`,
                  `SKUs: ${numberFmt.format(row.product_count)}`,
                  `Units: ${numberFmt.format(row.total_units)}`,
                ];
              },
            },
          },
        },
        scales: {
          x: {
            beginAtZero: true,
            border: { display: false },
            grid: { color: COLORS.grid },
            ticks: {
              color: COLORS.slate500,
              font: { family: FONT_FAMILY, size: 12 },
              maxTicksLimit: 5,
              callback: (value) => formatCompactCurrency(value),
            },
          },
          y: {
            border: { display: false },
            grid: { display: false },
            ticks: {
              color: COLORS.slate700,
              font: { family: FONT_FAMILY, size: 12, weight: "500" },
            },
          },
        },
      },
      plugins: [whiteBackgroundPlugin],
    });

    return true;
  }

  _renderSupplierPerformance(rows) {
    const hasSpend =
      Array.isArray(rows) &&
      rows.length > 0 &&
      rows.some((r) => (Number(r.total_spend) || 0) > 0);

    if (!hasSpend) {
      this._setEmptyState(
        "supplierPerformance",
        true,
        "No purchase spend recorded in this period."
      );
      return false;
    }

    this._setEmptyState("supplierPerformance", false);
    const canvas = this.dom.canvases.supplierPerformance;
    const labels = rows.map((r) => r.supplier_name);
    const spends = rows.map((r) => Number(r.total_spend) || 0);
    const barColors = rows.map((_, idx) =>
      idx === 0 ? COLORS.ink : COLORS.slate600
    );

    this._mountChart("supplierPerformance", canvas, {
      type: "bar",
      data: {
        labels,
        datasets: [
          {
            label: "Procurement Spend",
            data: spends,
            backgroundColor: barColors,
            hoverBackgroundColor: COLORS.ink,
            borderRadius: 4,
            borderSkipped: false,
            maxBarThickness: 22,
          },
        ],
      },
      options: {
        indexAxis: "y",
        responsive: true,
        maintainAspectRatio: false,
        animation: this._animationConfig(),
        plugins: {
          legend: { display: false },
          tooltip: {
            ...this._tooltipDefaults(),
            callbacks: {
              title: (items) => items[0]?.label || "",
              label: (ctx) => {
                const row = rows[ctx.dataIndex];
                if (!row) return "";
                const dayWord = row.lead_time_days === 1 ? "day" : "days";
                return [
                  `Spend: ${currencyExactFmt.format(row.total_spend)}`,
                  `Orders: ${numberFmt.format(row.order_count)}`,
                  `Products: ${numberFmt.format(row.product_count)}`,
                  `Lead time: ${numberFmt.format(row.lead_time_days)} ${dayWord}`,
                ];
              },
            },
          },
        },
        scales: {
          x: {
            beginAtZero: true,
            border: { display: false },
            grid: { color: COLORS.grid },
            ticks: {
              color: COLORS.slate500,
              font: { family: FONT_FAMILY, size: 12 },
              maxTicksLimit: 5,
              callback: (value) => formatCompactCurrency(value),
            },
          },
          y: {
            border: { display: false },
            grid: { display: false },
            ticks: {
              color: COLORS.slate700,
              font: { family: FONT_FAMILY, size: 12, weight: "500" },
            },
          },
        },
      },
      plugins: [whiteBackgroundPlugin],
    });

    return true;
  }

  exportPng(key, rangeWindow = "all") {
    const chart = this.instances.get(key);
    if (!chart) return { ok: false, label: EXPORT_TITLES[key] || key };

    const dataUrl = chart.toBase64Image("image/png", 1);
    const slug = EXPORT_SLUGS[key] || key;
    const link = document.createElement("a");
    link.href = dataUrl;
    link.download = `stocx-${slug}-${rangeWindow}.png`;
    document.body.appendChild(link);
    link.click();
    link.remove();

    return { ok: true, label: EXPORT_TITLES[key] || key };
  }
}

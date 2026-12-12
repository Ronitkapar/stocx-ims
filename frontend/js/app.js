/**
 * STOCX Frontend Controller
 * Manages application state, REST CRUD workflows, inline validation, CSV export,
 * and bidirectional synchronization with the Three.js 3D warehouse visualizer.
 */

import { api, ApiError } from "/js/api.js";
import { getUserInitials, logout, requireAuth } from "/js/auth.js";
import { AnalyticsCharts } from "/js/charts.js";
import { WarehouseScene3D } from "/js/scene3d.js";

const TAB_LABELS = {
  inventory: "Inventory",
  suppliers: "Suppliers",
  purchases: "Purchase Records",
  warehouse: "Warehouse 3D",
  graphs: "Graph View",
};

const STATUS_LABELS = {
  in_stock: "In Stock",
  low_stock: "Low Stock",
  out_of_stock: "Out of Stock",
};

const state = {
  currentUser: null,
  activeTab: "inventory",
  summary: {
    total_products: 0,
    total_units: 0,
    low_stock_count: 0,
    out_of_stock_count: 0,
    active_suppliers: 0,
    total_inventory_value: 0,
    total_purchases_value: 0,
  },
  invQuery: {
    search: "",
    category: "",
    supplier_id: "",
    status: "",
    page: 1,
    limit: 10,
  },
  invData: {
    items: [],
    total: 0,
    page: 1,
    limit: 10,
    pages: 1,
    categories: [],
  },
  allProducts: [],
  suppliers: [],
  filteredSuppliers: [],
  supSearch: "",
  poQuery: {
    search: "",
    supplier_id: "",
    product_id: "",
  },
  allPurchases: [],
  purchases: [],
  selectedProductId: null,
  hoveredProductId: null,
  inspectorDetail: null,
  pendingDelete: null,
  analyticsQuery: {
    range: "all",
    category: "",
  },
  analyticsData: null,
  analyticsDirty: true,
};

const currencyFmt = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const kpiCurrencyFmt = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 0,
  maximumFractionDigits: 0,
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

function formatMoney(value) {
  return currencyFmt.format(Number(value) || 0);
}

function formatKpiMoney(value) {
  const num = Number(value) || 0;
  return Math.abs(num - Math.round(num)) < 1e-9
    ? kpiCurrencyFmt.format(num)
    : currencyFmt.format(num);
}

function formatTimestamp(isoStr) {
  if (!isoStr) return "";
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return isoStr;
  return d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function todayIsoDate() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function debounce(fn, delayMs = 200) {
  let timerId = null;
  return (...args) => {
    clearTimeout(timerId);
    timerId = setTimeout(() => fn(...args), delayMs);
  };
}

// ============================================================================
// DOM References
// ============================================================================

const el = {
  brandSectionLabel: document.getElementById("brand-section-label"),
  globalSearch: document.getElementById("global-search-input"),
  globalSearchClear: document.getElementById("global-search-clear"),
  btnHeaderAddProduct: document.getElementById("btn-header-add-product"),
  btnHeaderRecordPurchase: document.getElementById("btn-header-record-purchase"),
  headerUserSession: document.getElementById("header-user-session"),
  headerUserInitials: document.getElementById("header-user-initials"),
  headerUserName: document.getElementById("header-user-name"),
  btnLogout: document.getElementById("btn-logout"),

  tabBtns: Array.from(document.querySelectorAll(".tab-btn")),
  viewPanels: {
    inventory: document.getElementById("view-inventory"),
    suppliers: document.getElementById("view-suppliers"),
    purchases: document.getElementById("view-purchases"),
    warehouse: document.getElementById("view-warehouse"),
    graphs: document.getElementById("view-graphs"),
  },

  // KPIs
  kpiTotalProducts: document.getElementById("kpi-total-products"),
  kpiLowStock: document.getElementById("kpi-low-stock"),
  kpiActiveSuppliers: document.getElementById("kpi-active-suppliers"),
  kpiInventoryValue: document.getElementById("kpi-inventory-value"),
  kpiTotalPurchases: document.getElementById("kpi-total-purchases"),

  // Inventory controls & table
  invSearch: document.getElementById("inv-filter-search"),
  invCategory: document.getElementById("inv-filter-category"),
  invSupplier: document.getElementById("inv-filter-supplier"),
  invStatus: document.getElementById("inv-filter-status"),
  btnExportCsv: document.getElementById("btn-export-csv"),
  invTbody: document.getElementById("inventory-tbody"),
  invPaginationInfo: document.getElementById("inv-pagination-info"),
  invPageIndicator: document.getElementById("inv-page-indicator"),
  btnInvPrev: document.getElementById("btn-inv-prev"),
  btnInvNext: document.getElementById("btn-inv-next"),

  // 3D Stage & Inspector
  warehouseSubtitle: document.getElementById("warehouse-subtitle"),
  warehouseFullSubtitle: document.getElementById("warehouse-full-subtitle"),
  sceneMountCompact: document.getElementById("scene-mount-compact"),
  sceneMountFull: document.getElementById("scene-mount-full"),
  warehouseStage: document.getElementById("warehouse-stage"),
  sceneCanvasHost: document.getElementById("scene-canvas-host"),
  sceneTooltip: document.getElementById("scene-tooltip"),
  sceneTooltipTitle: document.getElementById("scene-tooltip-title"),
  sceneTooltipSub: document.getElementById("scene-tooltip-sub"),
  btn3dZoomIn: document.getElementById("btn-3d-zoom-in"),
  btn3dZoomOut: document.getElementById("btn-3d-zoom-out"),
  btn3dReset: document.getElementById("btn-3d-reset"),
  inspectorContent: document.getElementById("inspector-content"),

  // Suppliers view
  supSearch: document.getElementById("sup-filter-search"),
  btnAddSupplier: document.getElementById("btn-add-supplier"),
  supTbody: document.getElementById("suppliers-tbody"),
  supCountInfo: document.getElementById("sup-count-info"),

  // Purchases view
  poSearch: document.getElementById("po-filter-search"),
  poSupplierFilter: document.getElementById("po-filter-supplier"),
  poProductFilter: document.getElementById("po-filter-product"),
  btnAddPurchase: document.getElementById("btn-add-purchase"),
  poTbody: document.getElementById("purchases-tbody"),
  poCountInfo: document.getElementById("po-count-info"),

  // Graph View (Analytics)
  graphRangeBtns: Array.from(document.querySelectorAll("[data-graph-range]")),
  graphCategory: document.getElementById("graph-filter-category"),
  graphKpiInventoryValue: document.getElementById("graph-kpi-inventory-value"),
  graphKpiStockHealth: document.getElementById("graph-kpi-stock-health"),
  graphKpiTotalSpend: document.getElementById("graph-kpi-total-spend"),
  graphKpiLeadTime: document.getElementById("graph-kpi-lead-time"),
  graphExportBtns: Array.from(document.querySelectorAll("[data-export-chart]")),
  coverageList: document.getElementById("coverage-list"),
  chartCanvases: {
    purchaseTrend: document.getElementById("chart-purchase-trend"),
    stockHealth: document.getElementById("chart-stock-health"),
    categoryValuation: document.getElementById("chart-category-valuation"),
    supplierPerformance: document.getElementById("chart-supplier-performance"),
  },
  chartWrappers: {
    stockHealth: document.getElementById("doughnut-wrap"),
  },
  chartEmpties: {
    purchaseTrend: document.getElementById("empty-purchase-trend"),
    stockHealth: document.getElementById("empty-stock-health"),
    categoryValuation: document.getElementById("empty-category-valuation"),
    supplierPerformance: document.getElementById("empty-supplier-performance"),
  },
  stockHealthLegend: document.getElementById("stock-health-legend"),

  // Product modal
  modalProduct: document.getElementById("modal-product"),
  modalProductTitle: document.getElementById("modal-product-title"),
  formProduct: document.getElementById("form-product"),
  prodFormError: document.getElementById("prod-form-error"),
  prodId: document.getElementById("prod-id"),
  prodSku: document.getElementById("prod-sku"),
  prodCategory: document.getElementById("prod-category"),
  categorySuggestions: document.getElementById("category-suggestions"),
  prodName: document.getElementById("prod-name"),
  prodSupplier: document.getElementById("prod-supplier"),
  prodNoSupplierHint: document.getElementById("prod-no-supplier-hint"),
  btnHintAddSupplier: document.getElementById("btn-hint-add-supplier"),
  prodStock: document.getElementById("prod-stock"),
  prodMin: document.getElementById("prod-min"),
  prodTarget: document.getElementById("prod-target"),
  prodCost: document.getElementById("prod-cost"),
  prodBay: document.getElementById("prod-bay"),
  prodShelf: document.getElementById("prod-shelf"),
  prodSubmitBtn: document.getElementById("prod-submit-btn"),

  // Supplier modal
  modalSupplier: document.getElementById("modal-supplier"),
  modalSupplierTitle: document.getElementById("modal-supplier-title"),
  formSupplier: document.getElementById("form-supplier"),
  supFormError: document.getElementById("sup-form-error"),
  supId: document.getElementById("sup-id"),
  supName: document.getElementById("sup-name"),
  supEmail: document.getElementById("sup-email"),
  supPhone: document.getElementById("sup-phone"),
  supLead: document.getElementById("sup-lead"),
  supSubmitBtn: document.getElementById("sup-submit-btn"),

  // Purchase modal
  modalPurchase: document.getElementById("modal-purchase"),
  modalPurchaseTitle: document.getElementById("modal-purchase-title"),
  formPurchase: document.getElementById("form-purchase"),
  poFormError: document.getElementById("po-form-error"),
  poId: document.getElementById("po-id"),
  poNumber: document.getElementById("po-number"),
  poDate: document.getElementById("po-date"),
  poProduct: document.getElementById("po-product"),
  poNoProductHint: document.getElementById("po-no-product-hint"),
  btnHintAddProduct: document.getElementById("btn-hint-add-product"),
  poSupplier: document.getElementById("po-supplier"),
  poQty: document.getElementById("po-qty"),
  poCost: document.getElementById("po-cost"),
  poTotalPreview: document.getElementById("po-total-preview"),
  poNotes: document.getElementById("po-notes"),
  poSubmitBtn: document.getElementById("po-submit-btn"),

  // Confirm delete modal
  modalConfirm: document.getElementById("modal-confirm"),
  modalConfirmTitle: document.getElementById("modal-confirm-title"),
  confirmError: document.getElementById("confirm-error"),
  confirmMessage: document.getElementById("confirm-message"),
  btnConfirmDelete: document.getElementById("btn-confirm-delete"),

  toastStack: document.getElementById("toast-stack"),
};

// ============================================================================
// Toast Notifications
// ============================================================================

function showToast(message, type = "success") {
  const toast = document.createElement("div");
  toast.className = `toast is-${type}`;
  toast.innerHTML = `
    <span>${escapeHtml(message)}</span>
    <button type="button" class="toast-close" aria-label="Dismiss">&times;</button>
  `;
  const remove = () => {
    if (toast.parentElement) toast.remove();
  };
  toast.querySelector(".toast-close").addEventListener("click", remove);
  el.toastStack.appendChild(toast);
  setTimeout(remove, 4200);
}

// ============================================================================
// Modal Helpers & Form Validation
// ============================================================================

function clearFormErrors(formEl, alertEl) {
  if (alertEl) {
    alertEl.hidden = true;
    alertEl.textContent = "";
  }
  formEl.querySelectorAll(".field-error").forEach((node) => {
    node.textContent = "";
  });
  formEl.querySelectorAll(".is-invalid").forEach((input) => {
    input.classList.remove("is-invalid");
  });
}

function applyFormErrors(formEl, alertEl, message, fieldErrors = {}) {
  clearFormErrors(formEl, alertEl);
  let hasField = false;
  for (const [field, errMsg] of Object.entries(fieldErrors)) {
    const errNode = formEl.querySelector(`[data-error-for="${field}"]`);
    const input = formEl.querySelector(`[name="${field}"]`);
    if (errNode) {
      errNode.textContent = errMsg;
      hasField = true;
    }
    if (input) input.classList.add("is-invalid");
  }
  if (alertEl && (message || !hasField)) {
    alertEl.textContent = message || "Please correct the highlighted fields.";
    alertEl.hidden = false;
  }
}

function openModal(modalEl) {
  modalEl.hidden = false;
  const focusTarget = modalEl.querySelector("input:not([type='hidden']), select, textarea, button");
  if (focusTarget) focusTarget.focus();
}

function closeModal(modalEl) {
  modalEl.hidden = true;
  if (modalEl === el.modalConfirm) {
    state.pendingDelete = null;
  }
}

// ============================================================================
// Three.js Scene Initialization
// ============================================================================

const scene3d = new WarehouseScene3D({
  stageEl: el.warehouseStage,
  canvasHostEl: el.sceneCanvasHost,
  tooltipEl: el.sceneTooltip,
  tooltipTitleEl: el.sceneTooltipTitle,
  tooltipSubEl: el.sceneTooltipSub,
  onSelect: (productId) => {
    handleSelectProduct(productId, { from3d: true, focusCamera: false });
  },
  onHover: (productId) => {
    state.hoveredProductId = productId;
    syncRowHighlightClasses();
    updateWarehouseSubtitle();
  },
});

const analyticsCharts = new AnalyticsCharts({
  canvases: el.chartCanvases,
  wrappers: el.chartWrappers,
  empties: el.chartEmpties,
  stockHealthLegend: el.stockHealthLegend,
});

// ============================================================================
// Data Fetching & Synchronization
// ============================================================================

async function refreshSummary() {
  state.summary = await api.getSummary();
  renderSummary();
}

async function refreshSuppliers(loadTable = true) {
  const allRes = await api.getSuppliers();
  state.suppliers = allRes.items;
  populateSupplierDropdowns();

  if (loadTable) {
    if (state.supSearch.trim()) {
      const filteredRes = await api.getSuppliers({ search: state.supSearch });
      state.filteredSuppliers = filteredRes.items;
    } else {
      state.filteredSuppliers = state.suppliers;
    }
    renderSuppliersTable();
  }
}

async function refreshAllProductsFor3D() {
  const res = await api.getProducts({ page: 1, limit: 500 });
  state.allProducts = res.items;
  populateCategoryControls(res.categories);
  populateProductDropdowns();
  scene3d.syncProducts(state.allProducts);

  // Choose default highlighted bay on initial load (Bay B-04 / SKU-10924 if present)
  if (state.selectedProductId === null && state.allProducts.length > 0) {
    const preferred =
      state.allProducts.find((p) => p.bay_code === "B-04") ||
      state.allProducts.find((p) => p.status === "low_stock") ||
      state.allProducts[0];
    state.selectedProductId = preferred.id;
    scene3d.selectProduct(preferred.id, { focusCamera: false });
  } else if (
    state.selectedProductId !== null &&
    !state.allProducts.some((p) => p.id === state.selectedProductId)
  ) {
    state.selectedProductId = null;
    state.inspectorDetail = null;
    scene3d.selectProduct(null);
  }

  updateWarehouseSubtitle();
}

async function refreshInventoryTable() {
  const res = await api.getProducts(state.invQuery);
  if (res.total === 0) {
    state.invQuery.page = 1;
    state.invData = { ...res, page: 1 };
  } else if (res.items.length === 0 && state.invQuery.page > 1) {
    state.invQuery.page = Math.min(state.invQuery.page, res.pages);
    state.invData = await api.getProducts(state.invQuery);
  } else {
    state.invData = res;
  }
  populateCategoryControls(state.invData.categories);
  renderInventoryTable();
}

async function refreshPurchases() {
  const hasFilter =
    Boolean(state.poQuery.search.trim()) ||
    Boolean(state.poQuery.supplier_id) ||
    Boolean(state.poQuery.product_id);
  const res = await api.getPurchases(state.poQuery);
  state.purchases = res.items;
  if (!hasFilter) {
    state.allPurchases = res.items;
  } else {
    const allRes = await api.getPurchases();
    state.allPurchases = allRes.items;
  }
  renderPurchasesTable();
}

async function refreshAnalytics() {
  try {
    const data = await api.getAnalytics(state.analyticsQuery);
    state.analyticsData = data;
    state.analyticsDirty = false;
    if (Array.isArray(data.categories)) {
      populateCategoryControls(data.categories);
    }
    renderAnalyticsSummary(data.summary);
    const availability = analyticsCharts.render(data, state.analyticsQuery);
    for (const btn of el.graphExportBtns) {
      const key = btn.dataset.exportChart;
      btn.disabled = !availability[key];
    }
    renderStockCoverage(data.stock_coverage || []);
  } catch (err) {
    showToast(
      err instanceof ApiError ? err.message : "Failed to load analytics data.",
      "error"
    );
  }
}

async function refreshInspectorDetail(productId) {
  if (!productId) {
    state.inspectorDetail = null;
    renderInspector();
    return;
  }
  try {
    state.inspectorDetail = await api.getProduct(productId);
  } catch (_err) {
    state.inspectorDetail = null;
  }
  renderInspector();
}

async function refreshAfterMutation({ reloadPurchases = false, reloadSuppliers = false } = {}) {
  state.analyticsDirty = true;
  const tasks = [refreshSummary(), refreshAllProductsFor3D(), refreshInventoryTable()];
  if (reloadSuppliers || state.activeTab === "suppliers") {
    tasks.push(refreshSuppliers(true));
  }
  if (reloadPurchases || reloadSuppliers || state.activeTab === "purchases") {
    tasks.push(refreshPurchases());
  }
  if (state.activeTab === "graphs") {
    tasks.push(refreshAnalytics());
  }
  await Promise.all(tasks);
  if (state.selectedProductId && state.activeTab === "warehouse") {
    await refreshInspectorDetail(state.selectedProductId);
  } else if (state.activeTab === "warehouse") {
    renderInspector();
  }
}

// ============================================================================
// Rendering Functions
// ============================================================================

function renderSummary() {
  el.kpiTotalProducts.textContent = numberFmt.format(state.summary.total_products);
  el.kpiLowStock.textContent = numberFmt.format(state.summary.low_stock_count);
  el.kpiActiveSuppliers.textContent = numberFmt.format(state.summary.active_suppliers);
  if (el.kpiInventoryValue) {
    el.kpiInventoryValue.textContent = formatKpiMoney(state.summary.total_inventory_value);
  }
  el.kpiTotalPurchases.textContent = formatKpiMoney(state.summary.total_purchases_value);
}

function populateCategoryControls(categories = []) {
  const optionsHtml =
    '<option value="">All categories</option>' +
    categories
      .map((cat) => `<option value="${escapeHtml(cat)}">${escapeHtml(cat)}</option>`)
      .join("");

  const currentInv = state.invQuery.category || el.invCategory.value;
  el.invCategory.innerHTML = optionsHtml;
  if (categories.includes(currentInv)) {
    el.invCategory.value = currentInv;
  } else {
    el.invCategory.value = "";
    state.invQuery.category = "";
  }

  if (el.graphCategory) {
    const currentGraph = state.analyticsQuery.category || el.graphCategory.value;
    el.graphCategory.innerHTML = optionsHtml;
    if (categories.includes(currentGraph)) {
      el.graphCategory.value = currentGraph;
    } else {
      el.graphCategory.value = "";
      state.analyticsQuery.category = "";
    }
  }

  el.categorySuggestions.innerHTML = categories
    .map((cat) => `<option value="${escapeHtml(cat)}"></option>`)
    .join("");
}

function renderAnalyticsSummary(summary) {
  const s = summary || {};
  el.graphKpiInventoryValue.textContent = formatKpiMoney(s.total_inventory_value || 0);
  el.graphKpiStockHealth.textContent = `${Number(s.stock_health_pct || 0).toFixed(1)}%`;
  el.graphKpiTotalSpend.textContent = formatKpiMoney(s.total_purchase_spend || 0);
  const lead = Number(s.avg_lead_time_days || 0).toFixed(1);
  el.graphKpiLeadTime.textContent = `${lead} days`;
}

function renderStockCoverage(items = []) {
  if (!items.length) {
    el.coverageList.innerHTML =
      '<div class="coverage-empty">No products match the current filter.</div>';
    return;
  }

  el.coverageList.innerHTML = items
    .map((item) => {
      const fillWidth = Math.min(100, Math.max(0, Number(item.fill_pct) || 0));
      const thresholdPct =
        item.target_stock > 0
          ? Math.min(100, Math.max(0, (item.min_threshold / item.target_stock) * 100))
          : 0;
      const statusLabel = STATUS_LABELS[item.status] || item.status;

      return `
        <div class="coverage-row">
          <div class="coverage-info">
            <div class="coverage-name">${escapeHtml(item.name)}</div>
            <div class="coverage-meta tabular-nums">${escapeHtml(item.sku)} &bull; Bay ${escapeHtml(item.bay_code)}</div>
          </div>
          <div class="coverage-bar-wrap">
            <div class="coverage-track" aria-label="${escapeHtml(item.sku)} stock coverage ${fillWidth.toFixed(1)}%">
              <div class="coverage-fill ${escapeHtml(item.status)}" style="width: ${fillWidth.toFixed(1)}%"></div>
              <span
                class="coverage-threshold-mark"
                style="left: ${thresholdPct.toFixed(1)}%"
                title="Min threshold: ${numberFmt.format(item.min_threshold)} units"
              ></span>
            </div>
          </div>
          <div class="coverage-stats tabular-nums">
            <div class="coverage-ratio">
              ${numberFmt.format(item.stock_qty)} <span class="coverage-ratio-muted">/ ${numberFmt.format(item.target_stock)} (${Number(item.fill_pct).toFixed(1)}%)</span>
            </div>
            <span class="status-pill ${escapeHtml(item.status)}">${escapeHtml(statusLabel)}</span>
          </div>
          <div class="coverage-action">
            <button
              type="button"
              class="btn btn-secondary btn-sm"
              data-action="restock-product"
              data-id="${item.id}"
            >Restock</button>
          </div>
        </div>
      `;
    })
    .join("");
}

function populateSupplierDropdowns() {
  const optionsHtml = state.suppliers
    .map((s) => `<option value="${s.id}">${escapeHtml(s.name)}</option>`)
    .join("");

  const preserveSelect = (selectEl, prefixOption, onCleared) => {
    const prev = selectEl.value;
    selectEl.innerHTML = `${prefixOption}${optionsHtml}`;
    if (prev && Array.from(selectEl.options).some((opt) => opt.value === prev)) {
      selectEl.value = prev;
    } else if (prev && onCleared) {
      onCleared();
    }
  };

  preserveSelect(el.invSupplier, '<option value="">All suppliers</option>', () => {
    state.invQuery.supplier_id = "";
  });
  preserveSelect(el.poSupplierFilter, '<option value="">All suppliers</option>', () => {
    state.poQuery.supplier_id = "";
  });
  preserveSelect(el.prodSupplier, '<option value="">Select supplier...</option>');
  preserveSelect(el.poSupplier, '<option value="">Select supplier...</option>');
}

function populateProductDropdowns() {
  const optionsHtml = state.allProducts
    .map(
      (p) =>
        `<option value="${p.id}">${escapeHtml(p.sku)} · ${escapeHtml(p.name)}</option>`
    )
    .join("");

  const preserveSelect = (selectEl, prefixOption, onCleared) => {
    const prev = selectEl.value;
    selectEl.innerHTML = `${prefixOption}${optionsHtml}`;
    if (prev && Array.from(selectEl.options).some((opt) => opt.value === prev)) {
      selectEl.value = prev;
    } else if (prev && onCleared) {
      onCleared();
    }
  };

  preserveSelect(el.poProductFilter, '<option value="">All products</option>', () => {
    state.poQuery.product_id = "";
  });
  preserveSelect(el.poProduct, '<option value="">Select product...</option>');
}

function renderInventoryTable() {
  const { items, total, page, limit, pages } = state.invData;

  if (items.length === 0) {
    const emptyMsg =
      state.allProducts.length === 0
        ? "No products yet. Add a supplier and create your first product to get started."
        : "No matching products found.";
    el.invTbody.innerHTML =
      `<tr><td colspan="7" class="table-empty">${emptyMsg}</td></tr>`;
  } else {
    el.invTbody.innerHTML = items
      .map((p) => {
        const pct = Math.min(100, Math.round((p.stock_qty / Math.max(1, p.target_stock)) * 100));
        const rowValue = Math.round(p.stock_qty * p.unit_cost * 100) / 100;
        const showRestock = p.status === "low_stock" || p.status === "out_of_stock";
        const isSelected = p.id === state.selectedProductId;
        const isHovered = p.id === state.hoveredProductId;
        const rowClass = [
          "is-selectable",
          isSelected ? "is-selected" : "",
          isHovered ? "is-hovered" : "",
        ]
          .filter(Boolean)
          .join(" ");

        return `
          <tr class="${rowClass}" data-product-id="${p.id}">
            <td class="sku-cell tabular-nums">${escapeHtml(p.sku)}</td>
            <td>
              <div class="product-primary">${escapeHtml(p.name)}</div>
              <div class="product-meta tabular-nums">${escapeHtml(p.category)} · Bay ${escapeHtml(p.bay_code)} · L${p.shelf_level}</div>
            </td>
            <td class="cell-secondary">${escapeHtml(p.supplier_name)}</td>
            <td class="stock-level-cell">
              <div class="stock-ratio tabular-nums">
                ${numberFmt.format(p.stock_qty)} <span class="stock-ratio-target">/ ${numberFmt.format(p.target_stock)}</span>
              </div>
              <div class="stock-bar-track">
                <div class="stock-bar-fill ${p.status}" style="width: ${pct}%"></div>
              </div>
            </td>
            <td class="num-col tabular-nums">
              <div>${formatMoney(p.unit_cost)}</div>
              <div class="product-meta tabular-nums">${formatMoney(rowValue)} total</div>
            </td>
            <td>
              <span class="status-pill ${p.status}">${STATUS_LABELS[p.status] || p.status}</span>
            </td>
            <td class="actions-col">
              <div class="row-actions">
                ${
                  showRestock
                    ? `<button type="button" class="btn-restock" data-action="restock-product" data-id="${p.id}">Restock</button>`
                    : ""
                }
                <button type="button" class="btn-icon-text" data-action="edit-product" data-id="${p.id}">Edit</button>
                <button type="button" class="btn-icon-text is-danger" data-action="delete-product" data-id="${p.id}">Delete</button>
              </div>
            </td>
          </tr>
        `;
      })
      .join("");
  }

  if (total === 0) {
    el.invPaginationInfo.textContent = "Showing 0 of 0 items";
  } else {
    const start = (page - 1) * limit + 1;
    const end = Math.min(page * limit, total);
    el.invPaginationInfo.textContent = `Showing ${start}–${end} of ${total} items`;
  }
  el.invPageIndicator.textContent = `${page} / ${pages}`;
  el.btnInvPrev.disabled = page <= 1;
  el.btnInvNext.disabled = page >= pages;
}

function syncRowHighlightClasses() {
  el.invTbody.querySelectorAll("tr[data-product-id]").forEach((tr) => {
    const id = Number(tr.dataset.productId);
    tr.classList.toggle("is-selected", id === state.selectedProductId);
    tr.classList.toggle("is-hovered", id === state.hoveredProductId);
  });
}

function updateWarehouseSubtitle() {
  const activeId = state.hoveredProductId ?? state.selectedProductId;
  const active = state.allProducts.find((p) => p.id === activeId);
  let text = "Zones A–C • Racking system";
  if (active) {
    text = `Zone ${active.bay_code} • Racking system`;
  } else if (state.allProducts.length === 0) {
    text = "Empty warehouse • Add products to populate bays";
  }
  el.warehouseSubtitle.textContent = text;
  el.warehouseFullSubtitle.textContent = text;
}

function renderSuppliersTable() {
  const items = state.filteredSuppliers;
  if (items.length === 0) {
    el.supTbody.innerHTML =
      '<tr><td colspan="6" class="table-empty">No suppliers found.</td></tr>';
  } else {
    el.supTbody.innerHTML = items
      .map(
        (s) => `
          <tr>
            <td class="product-primary">${escapeHtml(s.name)}</td>
            <td class="cell-secondary">${s.contact_email ? escapeHtml(s.contact_email) : "None"}</td>
            <td class="cell-secondary tabular-nums">${s.phone ? escapeHtml(s.phone) : "None"}</td>
            <td class="num-col tabular-nums">${s.lead_time_days} ${s.lead_time_days === 1 ? "day" : "days"}</td>
            <td class="num-col tabular-nums">${s.product_count}</td>
            <td class="actions-col">
              <div class="row-actions">
                <button type="button" class="btn-icon-text" data-action="edit-supplier" data-id="${s.id}">Edit</button>
                <button type="button" class="btn-icon-text is-danger" data-action="delete-supplier" data-id="${s.id}">Delete</button>
              </div>
            </td>
          </tr>
        `
      )
      .join("");
  }
  const label = items.length === 1 ? "supplier" : "suppliers";
  el.supCountInfo.textContent = `${items.length} ${label}`;
}

function renderPurchasesTable() {
  const items = state.purchases;
  if (items.length === 0) {
    el.poTbody.innerHTML =
      '<tr><td colspan="8" class="table-empty">No purchase records found.</td></tr>';
  } else {
    el.poTbody.innerHTML = items
      .map(
        (po) => `
          <tr>
            <td class="sku-cell tabular-nums">${escapeHtml(po.po_number)}</td>
            <td>
              <div class="product-primary">${escapeHtml(po.product_name)}</div>
              <div class="product-meta tabular-nums">${escapeHtml(po.sku)}${po.notes ? ` · ${escapeHtml(po.notes)}` : ""}</div>
            </td>
            <td class="cell-secondary">${escapeHtml(po.supplier_name)}</td>
            <td class="num-col tabular-nums">${numberFmt.format(po.quantity)}</td>
            <td class="num-col tabular-nums">${formatMoney(po.unit_cost)}</td>
            <td class="num-col tabular-nums"><strong>${formatMoney(po.total_cost)}</strong></td>
            <td class="cell-secondary tabular-nums">${escapeHtml(po.purchase_date)}</td>
            <td class="actions-col">
              <div class="row-actions">
                <button type="button" class="btn-icon-text" data-action="edit-purchase" data-id="${po.id}">Edit</button>
                <button type="button" class="btn-icon-text is-danger" data-action="delete-purchase" data-id="${po.id}">Delete</button>
              </div>
            </td>
          </tr>
        `
      )
      .join("");
  }
  const label = items.length === 1 ? "purchase record" : "purchase records";
  el.poCountInfo.textContent = `${items.length} ${label}`;
}

function renderInspector() {
  const detail = state.inspectorDetail;
  if (!detail) {
    const attentionItems = state.allProducts.filter(
      (p) => p.status === "low_stock" || p.status === "out_of_stock"
    );
    const quickList =
      attentionItems.length > 0
        ? `
          <div>
            <h4 class="inspector-section-title">Bays needing replenishment</h4>
            <ul class="quick-bay-list">
              ${attentionItems
                .slice(0, 6)
                .map(
                  (p) => `
                    <li>
                      <button type="button" class="quick-bay-btn" data-action="jump-bay" data-id="${p.id}">
                        <span class="tabular-nums"><strong>${escapeHtml(p.bay_code)}</strong> · ${escapeHtml(p.sku)}</span>
                        <span class="status-pill ${p.status}">${p.stock_qty} units</span>
                      </button>
                    </li>
                  `
                )
                .join("")}
            </ul>
          </div>
        `
        : "";

    el.inspectorContent.innerHTML = `
      <div class="inspector-empty">
        <h3 class="inspector-title">Select a bay crate</h3>
        <p class="inspector-copy">Click any crate in the 3D warehouse to inspect live stock levels, bay assignment, and movement history.</p>
      </div>
      ${quickList}
    `;
    return;
  }

  const pct = Math.min(100, Math.round((detail.stock_qty / Math.max(1, detail.target_stock)) * 100));
  const historyHtml =
    detail.stock_history && detail.stock_history.length > 0
      ? detail.stock_history
          .slice(0, 12)
          .map((h) => {
            const sign = h.change_amount > 0 ? "+" : "";
            const cls = h.change_amount >= 0 ? "is-pos" : "is-neg";
            return `
              <li class="history-item">
                <div>
                  <div class="history-reason">${escapeHtml(h.reason)}</div>
                  <div class="history-date tabular-nums">${escapeHtml(formatTimestamp(h.created_at))}</div>
                </div>
                <div>
                  <div class="history-delta tabular-nums ${cls}">${sign}${h.change_amount}</div>
                  <div class="history-result tabular-nums">Bal: ${h.resulting_qty}</div>
                </div>
              </li>
            `;
          })
          .join("")
      : '<li class="history-item"><span class="cell-secondary">No stock movements recorded yet.</span></li>';

  el.inspectorContent.innerHTML = `
    <div class="inspector-header-row">
      <div>
        <div class="inspector-sku tabular-nums">${escapeHtml(detail.sku)}</div>
        <h3 class="inspector-product-name">${escapeHtml(detail.name)}</h3>
      </div>
      <span class="status-pill ${detail.status}">${STATUS_LABELS[detail.status] || detail.status}</span>
    </div>

    <div>
      <div class="stock-ratio tabular-nums">
        ${numberFmt.format(detail.stock_qty)} <span class="stock-ratio-target">/ ${numberFmt.format(detail.target_stock)} target (min ${detail.min_threshold})</span>
      </div>
      <div class="stock-bar-track" style="max-width: none;">
        <div class="stock-bar-fill ${detail.status}" style="width: ${pct}%"></div>
      </div>
    </div>

    <div class="inspector-meta-grid">
      <div>
        <div class="inspector-meta-label">Location</div>
        <div class="inspector-meta-val tabular-nums">Bay ${escapeHtml(detail.bay_code)} · Shelf ${detail.shelf_level}</div>
      </div>
      <div>
        <div class="inspector-meta-label">Unit Cost</div>
        <div class="inspector-meta-val tabular-nums">${formatMoney(detail.unit_cost)}</div>
      </div>
      <div>
        <div class="inspector-meta-label">Category</div>
        <div class="inspector-meta-val">${escapeHtml(detail.category)}</div>
      </div>
      <div>
        <div class="inspector-meta-label">Supplier</div>
        <div class="inspector-meta-val">${escapeHtml(detail.supplier_name)}</div>
      </div>
    </div>

    <div class="inspector-actions">
      <button type="button" class="btn btn-primary btn-sm" data-action="restock-product" data-id="${detail.id}">Restock</button>
      <button type="button" class="btn btn-secondary btn-sm" data-action="edit-product" data-id="${detail.id}">Edit SKU</button>
    </div>

    <div>
      <h4 class="inspector-section-title">Recent stock history</h4>
      <ul class="history-list">${historyHtml}</ul>
    </div>
  `;
}

// ============================================================================
// Selection & Tab Navigation
// ============================================================================

async function handleSelectProduct(productId, { from3d = false, focusCamera = false } = {}) {
  state.selectedProductId = productId;
  syncRowHighlightClasses();
  updateWarehouseSubtitle();

  if (!from3d) {
    scene3d.selectProduct(productId, { focusCamera });
  } else if (state.activeTab === "inventory" && productId != null) {
    const row = el.invTbody.querySelector(`tr[data-product-id="${productId}"]`);
    if (row) {
      row.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }

  if (state.activeTab === "warehouse") {
    await refreshInspectorDetail(productId);
  }
}

async function switchTab(tabName) {
  if (!el.viewPanels[tabName]) return;
  state.activeTab = tabName;

  el.brandSectionLabel.textContent = TAB_LABELS[tabName] || "Inventory";

  for (const btn of el.tabBtns) {
    const isActive = btn.dataset.tab === tabName;
    btn.classList.toggle("is-active", isActive);
    btn.setAttribute("aria-selected", String(isActive));
  }

  for (const [key, panel] of Object.entries(el.viewPanels)) {
    const active = key === tabName;
    panel.hidden = !active;
    panel.classList.toggle("is-active", active);
  }

  // Sync top global search bar with active tab's query
  if (tabName === "inventory") {
    el.globalSearch.value = state.invQuery.search;
  } else if (tabName === "suppliers") {
    el.globalSearch.value = state.supSearch;
  } else if (tabName === "purchases") {
    el.globalSearch.value = state.poQuery.search;
  } else if (tabName === "graphs") {
    el.globalSearch.value = "";
  }
  el.globalSearchClear.hidden = !el.globalSearch.value;

  // Reuse single Three.js WebGL context cleanly across Inventory & Warehouse 3D tabs
  if (tabName === "inventory") {
    scene3d.mountTo(el.sceneMountCompact);
    scene3d.setPaused(false);
  } else if (tabName === "warehouse") {
    scene3d.mountTo(el.sceneMountFull);
    scene3d.setPaused(false);
    await refreshInspectorDetail(state.selectedProductId);
  } else {
    scene3d.setPaused(true);
    if (tabName === "suppliers") {
      await refreshSuppliers(true);
    } else if (tabName === "purchases") {
      await refreshPurchases();
    } else if (tabName === "graphs") {
      if (state.analyticsDirty || !state.analyticsData) {
        await refreshAnalytics();
      } else {
        analyticsCharts.resizeAll();
      }
    }
  }
}

// ============================================================================
// CRUD Modals: Products
// ============================================================================

function openProductModal(product = null) {
  clearFormErrors(el.formProduct, el.prodFormError);
  if (product) {
    el.modalProductTitle.textContent = `Edit Product · ${product.sku}`;
    el.prodSubmitBtn.textContent = "Save Changes";
    el.prodId.value = String(product.id);
    el.prodSku.value = product.sku;
    el.prodName.value = product.name;
    el.prodCategory.value = product.category;
    el.prodSupplier.value = String(product.supplier_id);
    el.prodStock.value = String(product.stock_qty);
    el.prodMin.value = String(product.min_threshold);
    el.prodTarget.value = String(product.target_stock);
    el.prodCost.value = Number(product.unit_cost).toFixed(2);
    el.prodBay.value = product.bay_code;
    el.prodShelf.value = String(product.shelf_level);
  } else {
    el.modalProductTitle.textContent = "Add Product";
    el.prodSubmitBtn.textContent = "Create Product";
    el.formProduct.reset();
    el.prodId.value = "";
    el.prodStock.value = "0";
    el.prodMin.value = "10";
    el.prodTarget.value = "50";
    el.prodCost.value = "0.00";
    el.prodShelf.value = "1";
    if (state.suppliers.length > 0) {
      el.prodSupplier.value = String(state.suppliers[0].id);
    }
  }
  if (el.prodNoSupplierHint) {
    el.prodNoSupplierHint.hidden = state.suppliers.length > 0;
  }
  openModal(el.modalProduct);
}

async function handleProductSubmit(event) {
  event.preventDefault();
  clearFormErrors(el.formProduct, el.prodFormError);

  const rawStock = el.prodStock.value.trim();
  const rawMin = el.prodMin.value.trim();
  const rawTarget = el.prodTarget.value.trim();
  const rawCost = el.prodCost.value.trim();

  const payload = {
    sku: el.prodSku.value.trim(),
    name: el.prodName.value.trim(),
    category: el.prodCategory.value.trim(),
    supplier_id: Number(el.prodSupplier.value),
    stock_qty: rawStock === "" ? NaN : Number(rawStock),
    min_threshold: rawMin === "" ? NaN : Number(rawMin),
    target_stock: rawTarget === "" ? NaN : Number(rawTarget),
    unit_cost: rawCost === "" ? NaN : Math.round(Number(rawCost) * 100) / 100,
    bay_code: el.prodBay.value.trim().toUpperCase(),
    shelf_level: Number(el.prodShelf.value),
  };

  const clientErrors = {};
  if (!payload.sku) clientErrors.sku = "SKU is required.";
  if (!payload.name) clientErrors.name = "Product name is required.";
  if (!payload.category) clientErrors.category = "Category is required.";
  if (!Number.isInteger(payload.supplier_id) || payload.supplier_id <= 0) {
    clientErrors.supplier_id = "Please select a supplier.";
  }
  if (!Number.isInteger(payload.stock_qty) || payload.stock_qty < 0) {
    clientErrors.stock_qty = "Must be an integer 0 or greater.";
  }
  if (!Number.isInteger(payload.min_threshold) || payload.min_threshold < 0) {
    clientErrors.min_threshold = "Must be an integer 0 or greater.";
  }
  if (!Number.isInteger(payload.target_stock) || payload.target_stock <= 0) {
    clientErrors.target_stock = "Must be an integer greater than 0.";
  }
  if (Number.isNaN(payload.unit_cost) || payload.unit_cost < 0) {
    clientErrors.unit_cost = "Must be 0 or greater.";
  }
  if (!payload.bay_code) {
    clientErrors.bay_code = "Bay code is required (e.g., B-04).";
  }
  if (![1, 2, 3].includes(payload.shelf_level)) {
    clientErrors.shelf_level = "Shelf level must be 1, 2, or 3.";
  }

  if (Object.keys(clientErrors).length > 0) {
    applyFormErrors(el.formProduct, el.prodFormError, "Please fix the highlighted fields.", clientErrors);
    return;
  }

  const editingId = el.prodId.value ? Number(el.prodId.value) : null;
  el.prodSubmitBtn.disabled = true;

  try {
    const saved = editingId
      ? await api.updateProduct(editingId, payload)
      : await api.createProduct(payload);

    closeModal(el.modalProduct);
    state.selectedProductId = saved.id;
    await refreshAfterMutation({ reloadSuppliers: true });
    scene3d.selectProduct(saved.id, { focusCamera: true });
    showToast(
      editingId ? `Updated ${saved.sku}.` : `Created ${saved.sku} in bay ${saved.bay_code}.`,
      "success"
    );
  } catch (err) {
    const message = err instanceof ApiError ? err.message : "Failed to save product.";
    const fieldErrors = err instanceof ApiError ? err.fieldErrors : {};
    applyFormErrors(el.formProduct, el.prodFormError, message, fieldErrors);
    showToast(message, "error");
  } finally {
    el.prodSubmitBtn.disabled = false;
  }
}

// ============================================================================
// CRUD Modals: Suppliers
// ============================================================================

function openSupplierModal(supplier = null) {
  clearFormErrors(el.formSupplier, el.supFormError);
  if (supplier) {
    el.modalSupplierTitle.textContent = "Edit Supplier";
    el.supSubmitBtn.textContent = "Save Changes";
    el.supId.value = String(supplier.id);
    el.supName.value = supplier.name;
    el.supEmail.value = supplier.contact_email || "";
    el.supPhone.value = supplier.phone || "";
    el.supLead.value = String(supplier.lead_time_days);
  } else {
    el.modalSupplierTitle.textContent = "Add Supplier";
    el.supSubmitBtn.textContent = "Create Supplier";
    el.formSupplier.reset();
    el.supId.value = "";
    el.supLead.value = "5";
  }
  openModal(el.modalSupplier);
}

async function handleSupplierSubmit(event) {
  event.preventDefault();
  clearFormErrors(el.formSupplier, el.supFormError);

  const rawLead = el.supLead.value.trim();
  const payload = {
    name: el.supName.value.trim(),
    contact_email: el.supEmail.value.trim() || null,
    phone: el.supPhone.value.trim() || null,
    lead_time_days: rawLead === "" ? NaN : Number(rawLead),
  };

  const clientErrors = {};
  if (!payload.name) clientErrors.name = "Supplier name is required.";
  if (payload.contact_email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(payload.contact_email)) {
    clientErrors.contact_email = "Enter a valid email address.";
  }
  if (!Number.isInteger(payload.lead_time_days) || payload.lead_time_days < 0) {
    clientErrors.lead_time_days = "Lead time must be 0 or more days.";
  }

  if (Object.keys(clientErrors).length > 0) {
    applyFormErrors(el.formSupplier, el.supFormError, "Please fix the highlighted fields.", clientErrors);
    return;
  }

  const editingId = el.supId.value ? Number(el.supId.value) : null;
  el.supSubmitBtn.disabled = true;

  try {
    const saved = editingId
      ? await api.updateSupplier(editingId, payload)
      : await api.createSupplier(payload);

    closeModal(el.modalSupplier);
    await refreshAfterMutation({ reloadSuppliers: true });
    showToast(editingId ? `Updated ${saved.name}.` : `Added supplier ${saved.name}.`, "success");
  } catch (err) {
    const message = err instanceof ApiError ? err.message : "Failed to save supplier.";
    const fieldErrors = err instanceof ApiError ? err.fieldErrors : {};
    applyFormErrors(el.formSupplier, el.supFormError, message, fieldErrors);
    showToast(message, "error");
  } finally {
    el.supSubmitBtn.disabled = false;
  }
}

// ============================================================================
// CRUD Modals: Purchase Records & One-Click Restock
// ============================================================================

function generateNextPoNumber() {
  const year = new Date().getFullYear();
  let maxSeq = 100;
  const source = state.allPurchases.length > 0 ? state.allPurchases : state.purchases;
  for (const po of source) {
    const match = String(po.po_number).match(/(\d+)$/);
    if (match) {
      maxSeq = Math.max(maxSeq, parseInt(match[1], 10));
    }
  }
  return `PO-${year}-${String(maxSeq + 1).padStart(4, "0")}`;
}

function updatePurchaseTotalPreview() {
  const qty = Math.max(0, Number(el.poQty.value) || 0);
  const roundedCost = Math.round(Math.max(0, Number(el.poCost.value) || 0) * 100) / 100;
  el.poTotalPreview.textContent = formatMoney(Math.round(qty * roundedCost * 100) / 100);
}

async function openPurchaseModal({ record = null, restockProduct = null } = {}) {
  clearFormErrors(el.formPurchase, el.poFormError);

  if (state.allPurchases.length === 0) {
    try {
      const res = await api.getPurchases();
      state.allPurchases = res.items;
      if (state.purchases.length === 0) {
        state.purchases = res.items;
      }
    } catch (_err) {
      // Ignore if offline; handled on submit
    }
  }

  if (record) {
    el.modalPurchaseTitle.textContent = `Edit Purchase · ${record.po_number}`;
    el.poSubmitBtn.textContent = "Save Changes";
    el.poId.value = String(record.id);
    el.poNumber.value = record.po_number;
    el.poDate.value = record.purchase_date;
    el.poProduct.value = String(record.product_id);
    el.poSupplier.value = String(record.supplier_id);
    el.poQty.value = String(record.quantity);
    el.poCost.value = Number(record.unit_cost).toFixed(2);
    el.poNotes.value = record.notes || "";
  } else if (restockProduct) {
    el.modalPurchaseTitle.textContent = `Restock · ${restockProduct.sku}`;
    el.poSubmitBtn.textContent = "Confirm Restock";
    el.formPurchase.reset();
    el.poId.value = "";
    el.poNumber.value = generateNextPoNumber();
    el.poDate.value = todayIsoDate();
    el.poProduct.value = String(restockProduct.id);
    el.poSupplier.value = String(restockProduct.supplier_id);
    el.poQty.value = String(Math.max(1, restockProduct.target_stock - restockProduct.stock_qty));
    el.poCost.value = Number(restockProduct.unit_cost).toFixed(2);
    el.poNotes.value = `Restock replenishment for ${restockProduct.sku}`;
  } else {
    el.modalPurchaseTitle.textContent = "Record Purchase";
    el.poSubmitBtn.textContent = "Record Purchase";
    el.formPurchase.reset();
    el.poId.value = "";
    el.poNumber.value = generateNextPoNumber();
    el.poDate.value = todayIsoDate();
    if (state.allProducts.length > 0) {
      const first = state.allProducts[0];
      el.poProduct.value = String(first.id);
      el.poSupplier.value = String(first.supplier_id);
      el.poCost.value = Number(first.unit_cost).toFixed(2);
    }
    el.poQty.value = "10";
    el.poNotes.value = "";
  }

  if (el.poNoProductHint) {
    el.poNoProductHint.hidden = state.allProducts.length > 0;
  }
  updatePurchaseTotalPreview();
  openModal(el.modalPurchase);
}

async function handlePurchaseSubmit(event) {
  event.preventDefault();
  clearFormErrors(el.formPurchase, el.poFormError);

  const rawQty = el.poQty.value.trim();
  const rawCost = el.poCost.value.trim();

  const payload = {
    po_number: el.poNumber.value.trim(),
    product_id: Number(el.poProduct.value),
    supplier_id: Number(el.poSupplier.value),
    quantity: rawQty === "" ? NaN : Number(rawQty),
    unit_cost: rawCost === "" ? NaN : Math.round(Number(rawCost) * 100) / 100,
    purchase_date: el.poDate.value.trim(),
    notes: el.poNotes.value.trim() || null,
  };

  const clientErrors = {};
  if (!payload.po_number) clientErrors.po_number = "PO number is required.";
  if (!Number.isInteger(payload.product_id) || payload.product_id <= 0) {
    clientErrors.product_id = "Please select a product.";
  }
  if (!Number.isInteger(payload.supplier_id) || payload.supplier_id <= 0) {
    clientErrors.supplier_id = "Please select a supplier.";
  }
  if (!Number.isInteger(payload.quantity) || payload.quantity <= 0) {
    clientErrors.quantity = "Quantity must be an integer greater than 0.";
  }
  if (Number.isNaN(payload.unit_cost) || payload.unit_cost < 0) {
    clientErrors.unit_cost = "Unit cost must be 0 or greater.";
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(payload.purchase_date)) {
    clientErrors.purchase_date = "Enter a valid date (YYYY-MM-DD).";
  }

  if (Object.keys(clientErrors).length > 0) {
    applyFormErrors(el.formPurchase, el.poFormError, "Please fix the highlighted fields.", clientErrors);
    return;
  }

  const editingId = el.poId.value ? Number(el.poId.value) : null;
  el.poSubmitBtn.disabled = true;

  try {
    const saved = editingId
      ? await api.updatePurchase(editingId, payload)
      : await api.createPurchase(payload);

    closeModal(el.modalPurchase);
    state.selectedProductId = saved.product_id;
    await refreshAfterMutation({ reloadPurchases: true });
    scene3d.selectProduct(saved.product_id, { focusCamera: state.activeTab === "inventory" || state.activeTab === "warehouse" });
    showToast(
      editingId
        ? `Updated ${saved.po_number} and synced stock.`
        : `Recorded ${saved.po_number} (+${saved.quantity} units to ${saved.sku}).`,
      "success"
    );
  } catch (err) {
    const message = err instanceof ApiError ? err.message : "Failed to save purchase record.";
    const fieldErrors = err instanceof ApiError ? err.fieldErrors : {};
    applyFormErrors(el.formPurchase, el.poFormError, message, fieldErrors);
    showToast(message, "error");
  } finally {
    el.poSubmitBtn.disabled = false;
  }
}

// ============================================================================
// Delete Confirmation Modal
// ============================================================================

function openDeleteModal({ title, message, onConfirm }) {
  el.modalConfirmTitle.textContent = title;
  el.confirmMessage.textContent = message;
  el.confirmError.hidden = true;
  el.confirmError.textContent = "";
  state.pendingDelete = onConfirm;
  openModal(el.modalConfirm);
}

async function handleConfirmDelete() {
  if (!state.pendingDelete) return;
  el.btnConfirmDelete.disabled = true;
  el.confirmError.hidden = true;
  try {
    await state.pendingDelete();
    closeModal(el.modalConfirm);
    state.pendingDelete = null;
  } catch (err) {
    const message = err instanceof ApiError ? err.message : "Delete failed.";
    el.confirmError.textContent = message;
    el.confirmError.hidden = false;
    showToast(message, "error");
  } finally {
    el.btnConfirmDelete.disabled = false;
  }
}

// ============================================================================
// CSV Export (Current Filtered Inventory)
// ============================================================================

function csvCell(value) {
  const str = String(value ?? "");
  if (/[",\n\r]/.test(str)) {
    return `"${str.replaceAll('"', '""')}"`;
  }
  return str;
}

async function handleExportCsv() {
  el.btnExportCsv.disabled = true;
  try {
    const res = await api.getProducts({
      search: state.invQuery.search,
      category: state.invQuery.category,
      supplier_id: state.invQuery.supplier_id,
      status: state.invQuery.status,
      page: 1,
      limit: 500,
    });

    const headers = [
      "SKU",
      "Product Name",
      "Category",
      "Supplier",
      "Bay Code",
      "Shelf Level",
      "Stock Qty",
      "Min Threshold",
      "Target Stock",
      "Unit Cost",
      "Status",
    ];
    const lines = [headers.map(csvCell).join(",")];
    for (const p of res.items) {
      lines.push(
        [
          p.sku,
          p.name,
          p.category,
          p.supplier_name,
          p.bay_code,
          p.shelf_level,
          p.stock_qty,
          p.min_threshold,
          p.target_stock,
          Number(p.unit_cost).toFixed(2),
          STATUS_LABELS[p.status] || p.status,
        ]
          .map(csvCell)
          .join(",")
      );
    }

    const blob = new Blob([lines.join("\r\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `stocx-inventory-${todayIsoDate()}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);

    showToast(`Exported ${res.items.length} inventory item(s) to CSV.`, "success");
  } catch (err) {
    showToast(err instanceof ApiError ? err.message : "CSV export failed.", "error");
  } finally {
    el.btnExportCsv.disabled = false;
  }
}

// ============================================================================
// Event Wiring
// ============================================================================

const applySearchDebounced = debounce(async (queryText) => {
  if (state.activeTab === "inventory") {
    state.invQuery.search = queryText;
    state.invQuery.page = 1;
    el.invSearch.value = queryText;
    await refreshInventoryTable();
  } else if (state.activeTab === "suppliers") {
    state.supSearch = queryText;
    el.supSearch.value = queryText;
    await refreshSuppliers(true);
  } else if (state.activeTab === "purchases") {
    state.poQuery.search = queryText;
    el.poSearch.value = queryText;
    await refreshPurchases();
  } else if (state.activeTab === "warehouse") {
    const q = queryText.trim().toLowerCase();
    if (!q) return;
    const match = state.allProducts.find(
      (p) =>
        p.sku.toLowerCase().includes(q) ||
        p.name.toLowerCase().includes(q) ||
        p.bay_code.toLowerCase().includes(q) ||
        p.supplier_name.toLowerCase().includes(q)
    );
    if (match) {
      await handleSelectProduct(match.id, { focusCamera: true });
    }
  } else if (state.activeTab === "graphs") {
    if (!queryText.trim()) return;
    state.invQuery.search = queryText;
    state.invQuery.page = 1;
    el.invSearch.value = queryText;
    await switchTab("inventory");
    await refreshInventoryTable();
  }
}, 200);

function wireEvents() {
  // Tabs
  for (const btn of el.tabBtns) {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  }
  document.getElementById("brand-home").addEventListener("click", (e) => {
    e.preventDefault();
    switchTab("inventory");
  });

  if (el.btnLogout) {
    el.btnLogout.addEventListener("click", async () => {
      el.btnLogout.disabled = true;
      try {
        await logout();
      } catch (_err) {
        // Proceed back to landing page even if session was already cleared
      }
      scene3d.dispose();
      analyticsCharts.destroyAll();
      window.location.assign("/");
    });
  }

  // Global search
  el.globalSearch.addEventListener("input", () => {
    el.globalSearchClear.hidden = !el.globalSearch.value;
    applySearchDebounced(el.globalSearch.value);
  });
  el.globalSearchClear.addEventListener("click", () => {
    el.globalSearch.value = "";
    el.globalSearchClear.hidden = true;
    applySearchDebounced("");
    el.globalSearch.focus();
  });

  // Header action buttons
  el.btnHeaderAddProduct.addEventListener("click", () => openProductModal(null));
  el.btnHeaderRecordPurchase.addEventListener("click", () => openPurchaseModal());
  el.btnAddSupplier.addEventListener("click", () => openSupplierModal(null));
  el.btnAddPurchase.addEventListener("click", () => openPurchaseModal());
  if (el.btnHintAddSupplier) {
    el.btnHintAddSupplier.addEventListener("click", () => {
      closeModal(el.modalProduct);
      openSupplierModal(null);
    });
  }
  if (el.btnHintAddProduct) {
    el.btnHintAddProduct.addEventListener("click", () => {
      closeModal(el.modalPurchase);
      openProductModal(null);
    });
  }

  // Inventory filters & pagination
  const debouncedInvSearch = debounce(async () => {
    state.invQuery.search = el.invSearch.value;
    state.invQuery.page = 1;
    el.globalSearch.value = el.invSearch.value;
    el.globalSearchClear.hidden = !el.invSearch.value;
    await refreshInventoryTable();
  }, 200);
  el.invSearch.addEventListener("input", debouncedInvSearch);

  el.invCategory.addEventListener("change", async () => {
    state.invQuery.category = el.invCategory.value;
    state.invQuery.page = 1;
    await refreshInventoryTable();
  });
  el.invSupplier.addEventListener("change", async () => {
    state.invQuery.supplier_id = el.invSupplier.value;
    state.invQuery.page = 1;
    await refreshInventoryTable();
  });
  el.invStatus.addEventListener("change", async () => {
    state.invQuery.status = el.invStatus.value;
    state.invQuery.page = 1;
    await refreshInventoryTable();
  });
  el.btnInvPrev.addEventListener("click", async () => {
    if (state.invQuery.page > 1) {
      state.invQuery.page -= 1;
      await refreshInventoryTable();
    }
  });
  el.btnInvNext.addEventListener("click", async () => {
    if (state.invQuery.page < state.invData.pages) {
      state.invQuery.page += 1;
      await refreshInventoryTable();
    }
  });
  el.btnExportCsv.addEventListener("click", handleExportCsv);

  // Inventory table bidirectional 3D sync + row actions
  el.invTbody.addEventListener("mouseover", (event) => {
    const row = event.target.closest("tr[data-product-id]");
    if (!row) return;
    const id = Number(row.dataset.productId);
    if (state.hoveredProductId !== id) {
      state.hoveredProductId = id;
      scene3d.hoverProduct(id);
      updateWarehouseSubtitle();
    }
  });
  el.invTbody.addEventListener("mouseleave", () => {
    if (state.hoveredProductId !== null) {
      state.hoveredProductId = null;
      scene3d.hoverProduct(null);
      updateWarehouseSubtitle();
    }
  });
  el.invTbody.addEventListener("click", (event) => {
    const actionBtn = event.target.closest("button[data-action]");
    if (actionBtn) {
      event.stopPropagation();
      handleProductAction(actionBtn.dataset.action, Number(actionBtn.dataset.id));
      return;
    }
    const row = event.target.closest("tr[data-product-id]");
    if (row) {
      handleSelectProduct(Number(row.dataset.productId), { focusCamera: true });
    }
  });

  // 3D Inspector actions
  el.inspectorContent.addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-action]");
    if (!btn) return;
    const action = btn.dataset.action;
    const id = Number(btn.dataset.id);
    if (action === "jump-bay") {
      handleSelectProduct(id, { focusCamera: true });
    } else {
      handleProductAction(action, id);
    }
  });

  // 3D Camera controls
  el.btn3dZoomIn.addEventListener("click", () => scene3d.zoomIn());
  el.btn3dZoomOut.addEventListener("click", () => scene3d.zoomOut());
  el.btn3dReset.addEventListener("click", () => scene3d.resetView());

  // Graph View (Analytics) filters, PNG exports & inline restock
  for (const btn of el.graphRangeBtns) {
    btn.addEventListener("click", async () => {
      const nextRange = btn.dataset.graphRange;
      if (!nextRange || state.analyticsQuery.range === nextRange) return;
      state.analyticsQuery.range = nextRange;
      for (const other of el.graphRangeBtns) {
        const active = other === btn;
        other.classList.toggle("is-active", active);
        other.setAttribute("aria-pressed", String(active));
      }
      await refreshAnalytics();
    });
  }

  el.graphCategory.addEventListener("change", async () => {
    state.analyticsQuery.category = el.graphCategory.value;
    await refreshAnalytics();
  });

  for (const btn of el.graphExportBtns) {
    btn.addEventListener("click", () => {
      const key = btn.dataset.exportChart;
      const res = analyticsCharts.exportPng(key, state.analyticsQuery.range);
      if (res.ok) {
        showToast(`Exported ${res.label} as PNG.`, "success");
      }
    });
  }

  el.coverageList.addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-action]");
    if (!btn) return;
    handleProductAction(btn.dataset.action, Number(btn.dataset.id));
  });

  // Suppliers view filters & actions
  const debouncedSupSearch = debounce(async () => {
    state.supSearch = el.supSearch.value;
    el.globalSearch.value = el.supSearch.value;
    el.globalSearchClear.hidden = !el.supSearch.value;
    await refreshSuppliers(true);
  }, 200);
  el.supSearch.addEventListener("input", debouncedSupSearch);

  el.supTbody.addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-action]");
    if (!btn) return;
    const id = Number(btn.dataset.id);
    const supplier = state.suppliers.find((s) => s.id === id);
    if (!supplier) return;

    if (btn.dataset.action === "edit-supplier") {
      openSupplierModal(supplier);
    } else if (btn.dataset.action === "delete-supplier") {
      openDeleteModal({
        title: "Delete supplier",
        message: `Are you sure you want to delete "${supplier.name}"? Suppliers linked to existing products or purchase records cannot be deleted.`,
        onConfirm: async () => {
          await api.deleteSupplier(supplier.id);
          await refreshAfterMutation({ reloadSuppliers: true });
          showToast(`Deleted supplier ${supplier.name}.`, "success");
        },
      });
    }
  });

  // Purchase records filters & actions
  const debouncedPoSearch = debounce(async () => {
    state.poQuery.search = el.poSearch.value;
    el.globalSearch.value = el.poSearch.value;
    el.globalSearchClear.hidden = !el.poSearch.value;
    await refreshPurchases();
  }, 200);
  el.poSearch.addEventListener("input", debouncedPoSearch);

  el.poSupplierFilter.addEventListener("change", async () => {
    state.poQuery.supplier_id = el.poSupplierFilter.value;
    await refreshPurchases();
  });
  el.poProductFilter.addEventListener("change", async () => {
    state.poQuery.product_id = el.poProductFilter.value;
    await refreshPurchases();
  });

  el.poTbody.addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-action]");
    if (!btn) return;
    const id = Number(btn.dataset.id);
    const record = state.purchases.find((po) => po.id === id);
    if (!record) return;

    if (btn.dataset.action === "edit-purchase") {
      openPurchaseModal({ record });
    } else if (btn.dataset.action === "delete-purchase") {
      openDeleteModal({
        title: "Delete purchase record",
        message: `Deleting ${record.po_number} will deduct ${record.quantity} units from ${record.sku} and log a stock reversal.`,
        onConfirm: async () => {
          await api.deletePurchase(record.id);
          await refreshAfterMutation({ reloadPurchases: true });
          showToast(`Deleted ${record.po_number} and reverted ${record.quantity} units.`, "success");
        },
      });
    }
  });

  // Purchase modal auto-fill supplier & unit cost when product changes
  el.poProduct.addEventListener("change", () => {
    const prod = state.allProducts.find((p) => p.id === Number(el.poProduct.value));
    if (prod && !el.poId.value) {
      el.poSupplier.value = String(prod.supplier_id);
      el.poCost.value = Number(prod.unit_cost).toFixed(2);
      updatePurchaseTotalPreview();
    }
  });
  el.poQty.addEventListener("input", updatePurchaseTotalPreview);
  el.poCost.addEventListener("input", updatePurchaseTotalPreview);

  // Forms
  el.formProduct.addEventListener("submit", handleProductSubmit);
  el.formSupplier.addEventListener("submit", handleSupplierSubmit);
  el.formPurchase.addEventListener("submit", handlePurchaseSubmit);
  el.btnConfirmDelete.addEventListener("click", handleConfirmDelete);

  // Modal closing (close buttons, backdrop click, Escape key)
  document.querySelectorAll("[data-close-modal]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const modal = document.getElementById(btn.dataset.closeModal);
      if (modal) closeModal(modal);
    });
  });

  document.querySelectorAll(".modal-backdrop").forEach((backdrop) => {
    backdrop.addEventListener("click", (event) => {
      if (event.target === backdrop) closeModal(backdrop);
    });
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      document.querySelectorAll(".modal-backdrop:not([hidden])").forEach((m) => closeModal(m));
    }
  });
}

function handleProductAction(action, productId) {
  const product =
    state.allProducts.find((p) => p.id === productId) ||
    state.invData.items.find((p) => p.id === productId);
  if (!product) return;

  if (action === "restock-product") {
    openPurchaseModal({ restockProduct: product });
  } else if (action === "edit-product") {
    openProductModal(product);
  } else if (action === "delete-product") {
    openDeleteModal({
      title: "Delete product",
      message: `Are you sure you want to delete ${product.sku} (${product.name})? Products linked to purchase records cannot be deleted.`,
      onConfirm: async () => {
        await api.deleteProduct(product.id);
        await refreshAfterMutation({ reloadSuppliers: true });
        showToast(`Deleted ${product.sku}.`, "success");
      },
    });
  }
}

// ============================================================================
// Bootstrap
// ============================================================================

function renderAuthenticatedUser(user) {
  state.currentUser = user;
  if (el.headerUserInitials) {
    el.headerUserInitials.textContent = getUserInitials(user.full_name);
  }
  if (el.headerUserName) {
    el.headerUserName.textContent = user.full_name;
  }
  if (el.headerUserSession) {
    el.headerUserSession.title = `${user.full_name} (${user.role})`;
  }
}

async function init() {
  const user = await requireAuth({ redirectTo: "/?login=1" });
  if (!user) {
    scene3d.dispose();
    return;
  }
  renderAuthenticatedUser(user);
  document.body.classList.remove("is-auth-checking");

  wireEvents();
  try {
    await Promise.all([
      refreshSummary(),
      refreshSuppliers(true),
      refreshAllProductsFor3D(),
      refreshInventoryTable(),
      refreshPurchases(),
    ]);
  } catch (err) {
    showToast(err instanceof ApiError ? err.message : "Failed to initialize dashboard.", "error");
  }
}

init();

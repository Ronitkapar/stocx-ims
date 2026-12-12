/**
 * STOCX REST API Client
 * Structured Fetch wrapper parsing FastAPI validation (422) and conflict (409/400/404) errors.
 */

export class ApiError extends Error {
  constructor(status, message, fieldErrors = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.fieldErrors = fieldErrors;
  }
}

function buildQuery(params = {}) {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && String(value).trim() !== "") {
      qs.set(key, String(value));
    }
  }
  const encoded = qs.toString();
  return encoded ? `?${encoded}` : "";
}

function parseFastApiError(status, body) {
  const fieldErrors = {};
  if (body && Array.isArray(body.detail)) {
    const messages = [];
    for (const item of body.detail) {
      const loc = Array.isArray(item.loc) ? item.loc : [];
      const field = loc[loc.length - 1];
      const msg = (item.msg || "Invalid value").replace(/^Value error,\s*/i, "");
      if (field && typeof field === "string" && field !== "body") {
        fieldErrors[field] = msg;
      }
      messages.push(field && field !== "body" ? `${field}: ${msg}` : msg);
    }
    return new ApiError(
      status,
      messages.join(" ") || "Please check the highlighted fields.",
      fieldErrors
    );
  }
  if (body && typeof body.detail === "string") {
    return new ApiError(status, body.detail, fieldErrors);
  }
  return new ApiError(status, `Request failed with status ${status}.`, fieldErrors);
}

async function request(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  let response;
  try {
    response = await fetch(path, {
      credentials: "same-origin",
      cache: "no-store",
      ...options,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
  } catch (_err) {
    throw new ApiError(0, "Unable to reach the STOCX server. Check that the backend is running.");
  }

  let body = null;
  const contentType = response.headers.get("content-type") || "";
  if (contentType.includes("application/json")) {
    body = await response.json().catch(() => null);
  }

  if (!response.ok) {
    if (response.status === 401 && window.location.pathname.startsWith("/app")) {
      window.location.replace("/?login=1");
    }
    throw parseFastApiError(response.status, body);
  }

  return body;
}

export const api = {
  getSummary() {
    return request("/api/dashboard/summary");
  },

  getAnalytics(params = {}) {
    return request(`/api/analytics${buildQuery(params)}`);
  },

  getProducts(params = {}) {
    return request(`/api/products${buildQuery(params)}`);
  },

  getProduct(id) {
    return request(`/api/products/${id}`);
  },

  createProduct(data) {
    return request("/api/products", { method: "POST", body: data });
  },

  updateProduct(id, data) {
    return request(`/api/products/${id}`, { method: "PUT", body: data });
  },

  deleteProduct(id) {
    return request(`/api/products/${id}`, { method: "DELETE" });
  },

  getSuppliers(params = {}) {
    return request(`/api/suppliers${buildQuery(params)}`);
  },

  getSupplier(id) {
    return request(`/api/suppliers/${id}`);
  },

  createSupplier(data) {
    return request("/api/suppliers", { method: "POST", body: data });
  },

  updateSupplier(id, data) {
    return request(`/api/suppliers/${id}`, { method: "PUT", body: data });
  },

  deleteSupplier(id) {
    return request(`/api/suppliers/${id}`, { method: "DELETE" });
  },

  getPurchases(params = {}) {
    return request(`/api/purchase-records${buildQuery(params)}`);
  },

  getPurchase(id) {
    return request(`/api/purchase-records/${id}`);
  },

  createPurchase(data) {
    return request("/api/purchase-records", { method: "POST", body: data });
  },

  updatePurchase(id, data) {
    return request(`/api/purchase-records/${id}`, { method: "PUT", body: data });
  },

  deletePurchase(id) {
    return request(`/api/purchase-records/${id}`, { method: "DELETE" });
  },
};

/**
 * STOCX Shared Authentication Helper
 * Cookie-backed session utilities shared across the landing page and dashboard.
 */

import { ApiError } from "/js/api.js";

function parseAuthError(status, body) {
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
      messages.push(msg);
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
  return new ApiError(status, `Authentication request failed (${status}).`, fieldErrors);
}

async function authRequest(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  let response;
  try {
    response = await fetch(path, {
      credentials: "same-origin",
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
    throw parseAuthError(response.status, body);
  }

  return body;
}

export async function getCurrentUser() {
  try {
    const data = await authRequest("/api/auth/me", { method: "GET" });
    return data?.user || null;
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      return null;
    }
    throw err;
  }
}

export async function login({ email, password }) {
  const data = await authRequest("/api/auth/login", {
    method: "POST",
    body: { email, password },
  });
  return data.user;
}

export async function register({ full_name, email, password, role }) {
  const payload = { full_name, email, password };
  if (role && String(role).trim()) {
    payload.role = String(role).trim();
  }
  const data = await authRequest("/api/auth/register", {
    method: "POST",
    body: payload,
  });
  return data.user;
}

export async function logout() {
  return authRequest("/api/auth/logout", { method: "POST" });
}

export async function requireAuth({ redirectTo = "/?login=1" } = {}) {
  try {
    const user = await getCurrentUser();
    if (!user) {
      window.location.replace(redirectTo);
      return null;
    }
    return user;
  } catch (_err) {
    window.location.replace(redirectTo);
    return null;
  }
}

export function getUserInitials(fullName) {
  const parts = String(fullName || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return "ST";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

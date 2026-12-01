import { getAuthToken } from "./ws-auth.js";

const BASE = import.meta.env.VITE_BACKEND_URL || "http://localhost:8000";

export function authHeaders(headers = {}) {
  const token = getAuthToken();
  return {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...headers,
  };
}

export function apiFetch(path, { headers, ...options } = {}) {
  const url = /^https?:\/\//i.test(path) ? path : `${BASE}${path}`;
  return fetch(url, {
    ...options,
    headers: authHeaders(headers),
  });
}

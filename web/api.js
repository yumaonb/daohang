(() => {
  "use strict";

  let base = null;
  let configError = null;
  let unauthorized = null;
  try {
    const url = new URL(window.NAV_CONFIG?.apiBase || "/", window.location.origin + "/");
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error("导航 API 地址配置无效");
    }
    base = url.origin + url.pathname.replace(/\/+$/, "");
  } catch (error) {
    configError = error;
  }

  function resolve(path) {
    if (configError) throw configError;
    // All callers stay within the configured backend, including its optional base path.
    const url = new URL(String(path).replace(/^\/+/, ""), base + "/");
    if (!url.href.startsWith(base + "/") || url.username || url.password) {
      throw new Error("请求地址超出配置的后端范围");
    }
    return url;
  }

  async function fetchAPI(path, options) {
    const url = resolve(path);
    const response = await window.fetch(url.href, {
      ...options,
      credentials: "include",
      cache: "no-store"
    });
    if (response.status === 401 && url.pathname !== new URL(base + "/api/login").pathname) {
      if (!unauthorized) {
        try {
          window.sessionStorage?.setItem("navigation-auth-redirect-notice", "1");
        } catch {
          // Storage may be unavailable; the redirect must still complete.
        }
        unauthorized = (async () => {
          try {
            if (typeof api.onUnauthorized === "function") await api.onUnauthorized();
            else await window.NavData?.clear("unauthorized");
          } catch {
            // A storage failure must not prevent the authentication redirect.
          } finally {
            window.location.assign("/login");
          }
        })();
      }
      await unauthorized;
    }
    return response;
  }

  async function requestJSON(path, options) {
    const response = await fetchAPI(path, options);
    let payload = null;
    try { payload = await response.json(); } catch { /* Errors may have no JSON body. */ }
    if (!response.ok) {
      const error = new Error(typeof payload?.error === "string" ? payload.error : "请求失败（" + response.status + "）");
      error.status = response.status;
      error.payload = payload;
      throw error;
    }
    return payload;
  }

  const api = {
    apiBase: base,
    scope: base,
    onUnauthorized: null,
    fetch: fetchAPI,
    requestJSON,
    site: () => requestJSON("/api/site")
  };
  window.NavAPI = api;
})();

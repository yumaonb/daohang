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

  const SITE_CACHE_TTL = 5 * 60 * 1000;
  const siteCacheKey = "navigation-site-metadata:" + String(window.location?.origin || "") + ":" + String(base || "");
  const siteListeners = new Set();
  let siteRefresh = null;
  let siteMemory = null;
  let siteRevision = 0;
  let siteFailureNoticeShown = false;

  function normalizeSiteMetadata(value) {
    if (!value || typeof value !== "object") return null;
    const siteTitle = typeof value.siteTitle === "string" ? value.siteTitle.trim() : "";
    if (!siteTitle || typeof value.passwordEnabled !== "boolean") return null;
    return { siteTitle, passwordEnabled: value.passwordEnabled };
  }

  function validSiteEntry(entry) {
    const data = normalizeSiteMetadata(entry?.data);
    const storedAt = entry?.storedAt;
    if (!data || !Number.isFinite(storedAt) || storedAt < 0 || storedAt > Date.now()) return null;
    return { data, storedAt };
  }

  function readSiteCache() {
    let entry = validSiteEntry(siteMemory);
    try {
      const raw = window.localStorage?.getItem(siteCacheKey);
      const disk = raw ? validSiteEntry(JSON.parse(raw)) : null;
      if (disk && (!entry || disk.storedAt > entry.storedAt)) entry = disk;
    } catch {
      // In-memory metadata still avoids repeated requests when storage is blocked.
    }
    return entry;
  }

  function writeSiteCache(value, storedAt = Date.now()) {
    const data = normalizeSiteMetadata(value);
    if (!data) return null;
    siteMemory = { data, storedAt };
    try {
      window.localStorage?.setItem(siteCacheKey, JSON.stringify(siteMemory));
    } catch {
      // Metadata remains usable in-memory even when local storage is unavailable.
    }
    return data;
  }

  function notifySiteListeners(data) {
    for (const listener of siteListeners) {
      try { listener(data); } catch { /* A metadata listener must not break refresh. */ }
    }
  }

  function notifySiteFailure(hasCache) {
    if (siteFailureNoticeShown) return;
    siteFailureNoticeShown = true;
    window.AppToast?.show(
      hasCache ? "站点信息刷新失败，继续使用已缓存信息。" : "站点信息加载失败，请稍后重试。",
      "error"
    );
  }

  function refreshSiteMetadata(hasCache) {
    if (siteRefresh) return siteRefresh;
    const revision = siteRevision;
    siteRefresh = (async () => {
      try {
        const data = normalizeSiteMetadata(await requestJSON("/api/site"));
        if (!data) throw new Error("站点信息响应无效");
        // A settings save may complete while this older GET is in flight.
        if (revision !== siteRevision) return readSiteCache()?.data || data;
        writeSiteCache(data);
        siteFailureNoticeShown = false;
        notifySiteListeners(data);
        return data;
      } catch (error) {
        notifySiteFailure(hasCache);
        throw error;
      } finally {
        siteRefresh = null;
      }
    })();
    return siteRefresh;
  }

  function site() {
    const cached = readSiteCache();
    if (cached) {
      if (Date.now() - cached.storedAt >= SITE_CACHE_TTL) {
        refreshSiteMetadata(true).catch(() => {});
      }
      return Promise.resolve(cached.data);
    }
    return refreshSiteMetadata(false);
  }

  function subscribeSite(listener) {
    if (typeof listener !== "function") return () => {};
    siteListeners.add(listener);
    return () => siteListeners.delete(listener);
  }

  function updateSiteCache(patch) {
    const cached = readSiteCache();
    const normalized = normalizeSiteMetadata({ ...cached?.data, ...patch });
    if (!normalized) return null;
    siteRevision += 1;
    const data = writeSiteCache(normalized);
    if (data) notifySiteListeners(data);
    return data;
  }

  const api = {
    apiBase: base,
    scope: base,
    onUnauthorized: null,
    fetch: fetchAPI,
    requestJSON,
    site,
    subscribeSite,
    updateSiteCache,
    siteCacheTTL: SITE_CACHE_TTL
  };
  window.NavAPI = api;
})();

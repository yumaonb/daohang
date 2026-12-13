(() => {
  "use strict";

  const SESSION_DRAWER_MOTION = 220;
  const LOGIN_LOG_LIMIT_MIN = 1;
  const LOGIN_LOG_LIMIT_MAX = 1000;
  const DEFAULT_LOGIN_LOG_LIMIT = 100;
  let titleRevision = 0;

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function setFormLoading(form, controls, loading) {
    form.classList.toggle("is-loading", loading);
    if (loading) form.setAttribute("aria-busy", "true");
    else form.removeAttribute("aria-busy");
    controls.forEach((control) => {
      control.disabled = loading;
    });
  }

  function setStatus(node, message, kind) {
    if (node) {
      node.textContent = "";
      node.className = "status";
    }
    if (message) window.AppToast.show(message, kind || "info");
  }

  function setFieldError(input, errorNode, message) {
    if (errorNode) errorNode.textContent = message || "";
    if (input) {
      if (message) input.setAttribute("aria-invalid", "true");
      else input.removeAttribute("aria-invalid");
    }
    if (message && !errorNode) window.AppToast.show(message, "error");
  }

  async function requestJSON(url, options) {
    return window.NavAPI.requestJSON(url, options);
  }

  function ensureLoginLogsNavigation() {
    for (const nav of document.querySelectorAll(".settings-nav")) {
      if (nav.querySelector('a[href="/settings/login-logs"]')) continue;
      const link = element("a", "settings-nav-item", "登录日志");
      link.href = "/settings/login-logs";
      nav.append(link);
    }
  }

  function applySiteMetadata(site) {
    if (!site || typeof site !== "object" || typeof site.siteTitle !== "string" || !site.siteTitle.trim()) return;
    const title = site.siteTitle.trim();
    document.querySelectorAll(".brand strong, .topbar-brand strong").forEach((node) => {
      node.textContent = title;
    });
    const page = document.querySelector(".topbar-page")?.textContent.trim();
    document.title = page ? page + " · " + title : title;
  }

  function handleSiteMetadata(site, revision = titleRevision) {
    if (revision === titleRevision) applySiteMetadata(site);
  }

  async function loadSiteMetadata() {
    const revision = titleRevision;
    window.NavAPI.subscribeSite?.((site) => handleSiteMetadata(site));
    try {
      handleSiteMetadata(await window.NavAPI.site(), revision);
    } catch {
      // The API cache layer owns the deduplicated failure toast.
    }
  }

  function initNavigationCache() {
    const root = document.documentElement;
    const key = "initNavigationCache";
    root.__appSettingsInit ||= new Set();
    if (root.__appSettingsInit.has(key)) return;
    const toggle = document.getElementById("navigation-cache-enabled");
    const clearButton = document.getElementById("clear-navigation-cache");
    const status = document.getElementById("navigation-cache-status");
    if (!toggle || !clearButton || !status || !window.NavData) return;
    root.__appSettingsInit.add(key);

    let busy = false;
    let lastWarning = "";

    function storageWarning(state) {
      if (state.storageError?.code === "CACHE_TOO_LARGE") {
        return "导航超过 5 MiB 本机缓存上限，仍可在线使用。本地副本清理状态未确认。";
      }
      if (state.storageError || !state.storageAvailable) {
        return "本机存储不可用，本地副本保留或清理状态未确认，导航仍可在线使用。";
      }
      return "";
    }

    function refreshStatus() {
      if (busy) return;
      const state = window.NavData.getStatus();
      toggle.checked = state.persistent;
      const warning = storageWarning(state);
      if (warning && warning !== lastWarning) setStatus(status, warning, "error");
      lastWarning = warning;
    }

    function setBusy(value) {
      busy = value;
      toggle.disabled = value;
      clearButton.disabled = value;
    }

    window.NavData.subscribe(refreshStatus);
    window.addEventListener("focus", refreshStatus);
    window.addEventListener("pageshow", refreshStatus);
    refreshStatus();

    toggle.addEventListener("change", async () => {
      if (busy) return;
      setBusy(true);
      toggle.setAttribute("aria-busy", "true");
      try {
        await window.NavData.setPersistence(toggle.checked);
        const state = window.NavData.getStatus();
        toggle.checked = state.persistent;
        const warning = storageWarning(state);
        lastWarning = warning;
        setStatus(status, warning || (state.persistent
          ? "已开启本机保留导航数据。"
          : "已关闭本机保留并清除本地副本。"), warning ? "error" : "success");
      } catch (error) {
        toggle.checked = window.NavData.isPersistent();
        setStatus(status, "更新设置失败：" + error.message, "error");
      } finally {
        toggle.removeAttribute("aria-busy");
        setBusy(false);
      }
    });

    clearButton.addEventListener("click", async () => {
      if (busy) return;
      const stopBusy = window.AppToast.busy(clearButton, "清除中");
      setBusy(true);
      try {
        await window.NavData.clear("settings");
        const warning = storageWarning(window.NavData.getStatus());
        lastWarning = warning;
        setStatus(status, warning || "本机导航数据已清除，点击刷新可重新加载。", warning ? "error" : "success");
      } catch {
        setStatus(status, "清除本机缓存失败，请重试。", "error");
      } finally {
        stopBusy();
        setBusy(false);
      }
    });
  }

  function browserLabel(userAgent) {
    const ua = String(userAgent || "").trim();
    if (!ua) return "未知设备";

    let browser = "未知浏览器";
    if (/Edg\//i.test(ua)) browser = "Microsoft Edge";
    else if (/OPR\/|Opera/i.test(ua)) browser = "Opera";
    else if (/CriOS|Chrome\//i.test(ua)) browser = "Chrome";
    else if (/FxiOS|Firefox\//i.test(ua)) browser = "Firefox";
    else if (/Safari\//i.test(ua)) browser = "Safari";
    else if (/curl\//i.test(ua)) browser = "curl";

    let platform = "";
    if (/iPhone|iPad|iPod/i.test(ua)) platform = "iOS";
    else if (/Android/i.test(ua)) platform = "Android";
    else if (/Windows/i.test(ua)) platform = "Windows";
    else if (/Macintosh|Mac OS X/i.test(ua)) platform = "macOS";
    else if (/Linux/i.test(ua)) platform = "Linux";
    return platform ? browser + " · " + platform : browser;
  }

  function trapFocus(container, event) {
    if (event.key !== "Tab") return;
    const focusable = Array.from(container.querySelectorAll(
      'a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )).filter((node) => !node.hidden && node.getClientRects().length > 0);
    if (focusable.length === 0) {
      event.preventDefault();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  function initSidebar() {
    const sidebar = document.getElementById("settings-sidebar");
    const backdrop = document.getElementById("settings-backdrop");
    const menuButton = document.getElementById("settings-menu-button");
    if (!sidebar || !backdrop || !menuButton) return;

    let lastFocus = null;
    const isMobile = () => window.matchMedia("(max-width: 860px)").matches;

    const syncMenuState = (open) => {
      menuButton.setAttribute("aria-expanded", String(open));
    };

    const open = () => {
      lastFocus = document.activeElement;
      sidebar.classList.add("is-open");
      backdrop.classList.add("is-open");
      syncMenuState(true);
      document.body.classList.add("sidebar-open");
    };

    const close = (restoreFocus) => {
      const wasOpen = sidebar.classList.contains("is-open");
      sidebar.classList.remove("is-open");
      backdrop.classList.remove("is-open");
      syncMenuState(false);
      document.body.classList.remove("sidebar-open");
      if (restoreFocus && wasOpen && lastFocus instanceof HTMLElement) {
        lastFocus.focus();
      }
    };

    menuButton.addEventListener("click", () => {
      if (sidebar.classList.contains("is-open")) {
        close(true);
      } else {
        open();
      }
    });
    backdrop.addEventListener("click", () => close(true));
    sidebar.addEventListener("keydown", (event) => {
      if (isMobile() && sidebar.classList.contains("is-open")) {
        trapFocus(sidebar, event);
      }
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && sidebar.classList.contains("is-open")) {
        close(true);
      }
    });
    window.addEventListener("resize", () => {
      if (!isMobile()) {
        close(false);
      }
    });
    syncMenuState(sidebar.classList.contains("is-open"));
  }

  function initConfig() {
    const root = document.documentElement;
    const key = "initConfig";
    root.__appSettingsInit ||= new Set();
    if (root.__appSettingsInit.has(key)) return;
    const form = document.getElementById("config-form");
    if (!form) return;
    const input = document.getElementById("session-timeout");
    const enabledInput = document.getElementById("password-enabled");
    const logLimitInput = document.getElementById("login-log-limit");
    const saveButton = document.getElementById("save-config-button");
    const status = document.getElementById("config-status");
    const timeoutError = document.getElementById("session-timeout-error");
    const logLimitError = document.getElementById("login-log-limit-error");
    const controls = [input, enabledInput, logLimitInput, saveButton].filter(Boolean);
    if (!input || !enabledInput || !saveButton) return;
    root.__appSettingsInit.add(key);
    if (logLimitInput) {
      logLimitInput.min = String(LOGIN_LOG_LIMIT_MIN);
      logLimitInput.max = String(LOGIN_LOG_LIMIT_MAX);
      if (!logLimitInput.value) logLimitInput.value = String(DEFAULT_LOGIN_LOG_LIMIT);
    }

    function applyLogLimit(config) {
      if (!logLimitInput) return;
      const limit = Number(config && config.login_log_limit);
      logLimitInput.value = String(Number.isInteger(limit) && limit >= LOGIN_LOG_LIMIT_MIN && limit <= LOGIN_LOG_LIMIT_MAX ? limit : DEFAULT_LOGIN_LOG_LIMIT);
    }
    async function load() {
      setFormLoading(form, controls, true);
      setFieldError(input, timeoutError, "");
      setFieldError(logLimitInput, logLimitError, "");
      try {
        const config = await requestJSON("/api/config", { headers: { Accept: "application/json" } });
        const timeout = Number(config && config.session_timeout_days);
        if (Number.isInteger(timeout) && timeout >= 1 && timeout <= 400) input.value = String(timeout);
        enabledInput.checked = Boolean(config && config.password_enabled);
        applyLogLimit(config);
      } catch (error) {
        if (error.message !== "unauthorized") setStatus(status, "加载配置失败，请刷新页面后重试", "error");
      } finally {
        setFormLoading(form, controls, false);
      }
    }
    async function save(event) {
      event.preventDefault();
      setFieldError(input, timeoutError, "");
      setFieldError(logLimitInput, logLimitError, "");
      const timeout = Number(input.value);
      if (!Number.isInteger(timeout) || timeout < 1 || timeout > 400) {
        setFieldError(input, timeoutError, "登录超时必须是 1 至 400 的整数");
        input.focus();
        return;
      }
      let logLimit;
      if (logLimitInput) {
        logLimit = Number(logLimitInput.value);
        if (!Number.isInteger(logLimit) || logLimit < LOGIN_LOG_LIMIT_MIN || logLimit > LOGIN_LOG_LIMIT_MAX) {
          setFieldError(logLimitInput, logLimitError, `登录日志保留上限必须是 ${LOGIN_LOG_LIMIT_MIN} 至 ${LOGIN_LOG_LIMIT_MAX} 的整数`);
          logLimitInput.focus();
          return;
        }
      }
      const stopBusy = window.AppToast.busy(saveButton, "保存中");
      try {
        const payload = { session_timeout_days: timeout, password_enabled: enabledInput.checked };
        if (logLimitInput) payload.login_log_limit = logLimit;
        const config = await requestJSON("/api/config", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify(payload)
        });
        applyLogLimit(config);
        window.NavAPI.updateSiteCache?.({ siteTitle: config.site_title, passwordEnabled: config.password_enabled });
        setStatus(status, "配置已保存并立即生效", "success");
      } catch (error) {
        if (error.message !== "unauthorized") setStatus(status, "保存失败：" + error.message, "error");
      } finally {
        stopBusy();
      }
    }
    form.addEventListener("submit", save);
    input.addEventListener("input", () => setFieldError(input, timeoutError, ""));
    logLimitInput?.addEventListener("input", () => setFieldError(logLimitInput, logLimitError, ""));
    return load();
  }

  function initSite() {
    const root = document.documentElement;
    const key = "initSite";
    root.__appSettingsInit ||= new Set();
    if (root.__appSettingsInit.has(key)) return;
    const form = document.getElementById("site-form");
    if (!form) return;
    const titleInput = document.getElementById("site-title");
    const saveButton = document.getElementById("save-site-button");
    const status = document.getElementById("site-status");
    const titleError = document.getElementById("site-title-error");
    if (!titleInput || !saveButton) return;
    root.__appSettingsInit.add(key);
    async function load() {
      setFormLoading(form, [titleInput, saveButton], true);
      setFieldError(titleInput, titleError, "");
      try {
        const config = await requestJSON("/api/config", { headers: { Accept: "application/json" } });
        if (config && typeof config.site_title === "string" && config.site_title) {
          titleInput.value = config.site_title;
          titleRevision += 1;
          applySiteMetadata({ siteTitle: config.site_title });
        }
      } catch (error) {
        if (error.message !== "unauthorized") setStatus(status, "加载配置失败，请刷新页面后重试", "error");
      } finally {
        setFormLoading(form, [titleInput, saveButton], false);
      }
    }
    async function save(event) {
      event.preventDefault();
      setFieldError(titleInput, titleError, "");
      const title = titleInput.value.trim();
      if (title === "" || Array.from(title).length > 30) {
        setFieldError(titleInput, titleError, "站点标题长度必须在 1 至 30 个字符");
        titleInput.focus();
        return;
      }
      const stopBusy = window.AppToast.busy(saveButton, "保存中");
      try {
        const config = await requestJSON("/api/config", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ site_title: title })
        });
        titleInput.value = config.site_title;
        titleRevision += 1;
        applySiteMetadata({ siteTitle: config.site_title });
        window.NavAPI.updateSiteCache?.({ siteTitle: config.site_title, passwordEnabled: config.password_enabled });
        setStatus(status, "设置已保存并立即生效", "success");
      } catch (error) {
        if (error.message !== "unauthorized") setStatus(status, "保存失败：" + error.message, "error");
      } finally {
        stopBusy();
      }
    }
    form.addEventListener("submit", save);
    titleInput.addEventListener("input", () => setFieldError(titleInput, titleError, ""));
    return load();
  }

  function initSessions() {
    const root = document.documentElement;
    const key = "initSessions";
    root.__appSettingsInit ||= new Set();
    if (root.__appSettingsInit.has(key)) return;
    const tbody = document.getElementById("sessions-body");
    if (!tbody) return;

    const refreshButton = document.getElementById("refresh-sessions-button");
    const logoutAllButton = document.getElementById("logout-all-button");
    const status = document.getElementById("sessions-status");
    const drawer = document.getElementById("session-drawer");
    const drawerMask = document.getElementById("drawer-mask");
    const drawerClose = document.getElementById("drawer-close");
    const drawerPanel = drawer?.querySelector(".drawer-panel");
    const drawerTitle = document.getElementById("drawer-title");
    const drawerBody = document.getElementById("drawer-body");
    const drawerFooter = document.getElementById("drawer-footer");
    const drawerAction = document.getElementById("drawer-action");
    if (!drawer || !drawerPanel || !drawerTitle || !drawerBody || !drawerFooter || !drawerAction) return;
    root.__appSettingsInit.add(key);

    const state = {
      sessions: [],
      loaded: false,
      loading: false,
      drawerMode: "",
      activeSession: null,
      lastFocus: null,
      closeTimer: 0
    };

    function emptyRow(message) {
      const row = element("tr");
      const cell = element("td", "table-empty", message);
      cell.colSpan = 4;
      row.append(cell);
      return row;
    }

    function skeletonLine(className) {
      const line = element("span", "skeleton skeleton-table-line " + className);
      line.setAttribute("aria-hidden", "true");
      return line;
    }

    function loadingRows() {
      const fragment = document.createDocumentFragment();
      for (let index = 0; index < 4; index += 1) {
        const row = element("tr", "session-skeleton-row");
        row.setAttribute("aria-hidden", "true");

        const deviceCell = element("td");
        deviceCell.append(
          skeletonLine("is-device"),
          skeletonLine("is-device-meta")
        );

        const ipCell = element("td");
        ipCell.append(skeletonLine("is-ip"));

        const timeCell = element("td");
        timeCell.append(skeletonLine("is-time"));

        const actionCell = element("td", "session-action-cell");
        actionCell.append(skeletonLine("is-action"));

        row.append(deviceCell, ipCell, timeCell, actionCell);
        fragment.append(row);
      }
      return fragment;
    }

    function detailRow(label, value, mono) {
      const dt = element("dt", "", label);
      const dd = element("dd", mono ? "mono" : "", value || "未知");
      const item = element("div", "drawer-detail");
      item.append(dt, dd);
      return item;
    }

    function renderSessions() {
      tbody.replaceChildren();
      if (state.sessions.length === 0) {
        tbody.append(emptyRow("暂无有效登录设备"));
        return;
      }

      for (const session of state.sessions) {
        const row = element("tr", session.is_current ? "session-row is-current" : "session-row");
        const deviceCell = element("td", "device-cell");
        const deviceName = element("button", "device-name-button", browserLabel(session.user_agent));
        deviceName.type = "button";
        deviceName.title = "查看设备完整信息";
        deviceName.addEventListener("click", () => openDetails(session, deviceName));

        const nameLine = element("div", "device-name-line");
        nameLine.append(deviceName);
        if (session.is_current) nameLine.append(element("span", "current-badge", "当前设备"));
        deviceCell.append(
          nameLine,
          element("div", "device-meta", "会话 " + session.session_id)
        );

        const ipCell = element("td", "mono-cell", session.ip || "未知");
        const timeCell = element("td", "time-cell", session.last_used || "未知");
        const actionCell = element("td", "session-action-cell");
        if (session.is_current) {
          const current = element("button", "button button-ghost button-small", "当前设备");
          current.type = "button";
          current.disabled = true;
          actionCell.append(current);
        } else {
          const revoke = element("button", "button button-secondary button-small", "下线");
          revoke.type = "button";
          revoke.addEventListener("click", () => openRevoke(session, revoke));
          actionCell.append(revoke);
        }

        row.append(deviceCell, ipCell, timeCell, actionCell);
        tbody.append(row);
      }
    }

    function setDrawerMode(mode) {
      state.drawerMode = mode;
      const revokeMode = mode === "revoke" || mode === "logout-all";
      drawerFooter.hidden = !revokeMode;
      drawerAction.disabled = false;
      drawerAction.textContent = mode === "logout-all" ? "确认全部下线" : "确认下线";
    }

    function openDrawer() {
      window.clearTimeout(state.closeTimer);
      state.lastFocus = document.activeElement;
      drawer.setAttribute("aria-hidden", "false");
      drawer.classList.add("is-open");
      document.body.classList.add("drawer-open");
      window.setTimeout(() => drawerClose?.focus(), SESSION_DRAWER_MOTION);
    }

    function closeDrawer(restoreFocus) {
      if (!drawer.classList.contains("is-open")) return;
      drawer.classList.remove("is-open");
      drawer.setAttribute("aria-hidden", "true");
      document.body.classList.remove("drawer-open");
      state.activeSession = null;
      state.drawerMode = "";
      window.clearTimeout(state.closeTimer);
      state.closeTimer = window.setTimeout(() => {
        if (restoreFocus && state.lastFocus instanceof HTMLElement) {
          state.lastFocus.focus();
        }
        state.lastFocus = null;
      }, SESSION_DRAWER_MOTION);
    }

    function openDetails(session, trigger) {
      state.activeSession = session;
      state.lastFocus = trigger || document.activeElement;
      drawerTitle.textContent = "设备信息";
      drawerBody.replaceChildren();
      drawerBody.append(
        element("p", "drawer-summary", browserLabel(session.user_agent))
      );
      const details = element("dl", "drawer-details");
      details.append(
        detailRow("设备", browserLabel(session.user_agent)),
        detailRow("IP 地址", session.ip, true),
        detailRow("会话 ID", session.session_id, true),
        detailRow("最后活跃", session.last_used),
        detailRow("状态", session.is_current ? "当前设备" : "已登录")
      );
      drawerBody.append(details, element("p", "drawer-note", "会话 ID 仅用于识别设备，不包含登录凭证。"));
      setDrawerMode("details");
      openDrawer();
    }

    function openRevoke(session, trigger) {
      state.activeSession = session;
      state.lastFocus = trigger || document.activeElement;
      drawerTitle.textContent = "下线设备";
      drawerBody.replaceChildren();
      drawerBody.append(
        element("p", "drawer-summary", browserLabel(session.user_agent)),
        element("p", "drawer-warning", "该设备将立即失去登录状态，下次访问时需要重新登录。"),
        element("p", "drawer-note", "IP 地址：" + (session.ip || "未知") + "\n最后活跃：" + (session.last_used || "未知"))
      );
      setDrawerMode("revoke");
      openDrawer();
    }

    function openLogoutAll(trigger) {
      state.activeSession = null;
      state.lastFocus = trigger || document.activeElement;
      drawerTitle.textContent = "全部下线";
      drawerBody.replaceChildren(
        element("p", "drawer-warning", "所有登录设备都会立即退出，包括当前设备。之后需要重新输入访问密码。"),
        element("p", "drawer-note", "此操作不会删除导航数据或修改会话有效期。")
      );
      setDrawerMode("logout-all");
      openDrawer();
    }

    async function loadSessions(showLoading) {
      if (state.loading) return;
      state.loading = true;
      tbody.setAttribute("aria-busy", "true");
      const stopRefresh = window.AppToast.busy(refreshButton, "刷新中");
      if (logoutAllButton) logoutAllButton.disabled = true;
      if (showLoading) {
        tbody.replaceChildren(loadingRows());
        setStatus(status, "");
      }
      try {
        const sessions = await requestJSON("/api/sessions", {
          headers: { Accept: "application/json" }
        });
        state.sessions = Array.isArray(sessions) ? sessions : [];
        state.loaded = true;
        renderSessions();
        setStatus(status, "");
      } catch (error) {
        if (error.message !== "unauthorized") {
          state.sessions = [];
          renderSessions();
          setStatus(status, "加载设备失败，请刷新页面后重试", "error");
        }
      } finally {
        state.loading = false;
        tbody.removeAttribute("aria-busy");
        stopRefresh();
        if (logoutAllButton) logoutAllButton.disabled = false;
      }
    }

    async function revokeSession() {
      const session = state.activeSession;
      if (!session) return;
      const stopBusy = window.AppToast.busy(drawerAction, "下线中");
      if (session.is_current) {
        try { await window.NavData?.clear("self-revoke"); } catch { /* Attempt server revocation regardless. */ }
      }
      try {
        await requestJSON("/api/sessions/revoke", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json"
          },
          body: JSON.stringify({ session_id: session.session_id })
        });
        closeDrawer(true);
        if (session.is_current) {
          try { await window.NavData?.clear("self-revoke"); } catch { /* Keep the revoked session on the login path. */ }
          window.location.replace("/login");
          return;
        }
        setStatus(status, "设备已下线", "success");
        await loadSessions(false);
      } catch (error) {
        if (error.message !== "unauthorized") {
          setStatus(status, "下线失败：" + error.message, "error");
        }
      } finally {
        stopBusy();
      }
    }

    async function logoutAll() {
      const stopBusy = window.AppToast.busy(drawerAction, "下线中");
      let cacheCleared = false;
      try {
        await window.NavData.clear("logout-all");
        const cache = window.NavData.getStatus();
        cacheCleared = cache.storageAvailable && !cache.storageError;
      } catch { /* Attempt server revocation even if local cleanup fails. */ }
      try {
        await requestJSON("/api/logout-all", { method: "POST" });
        window.location.replace("/login");
      } catch (error) {
        if (error.status === 401 || error.message === "unauthorized") {
          window.location.replace("/login");
          return;
        } else {
          const cacheMessage = cacheCleared ? "本机缓存已清除" : "本机缓存清理未确认";
          setStatus(status, cacheMessage + "，但服务端会话未确认撤销：" + error.message, "error");
        }
        stopBusy();
      }
    }

    drawerAction.addEventListener("click", () => {
      if (state.drawerMode === "logout-all") logoutAll();
      else if (state.drawerMode === "revoke") revokeSession();
    });
    drawerClose?.addEventListener("click", () => closeDrawer(true));
    drawerMask?.addEventListener("click", () => closeDrawer(true));
    drawerPanel.addEventListener("keydown", (event) => trapFocus(drawerPanel, event));
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && drawer.classList.contains("is-open")) {
        closeDrawer(true);
      }
    });
    refreshButton?.addEventListener("click", () => loadSessions(false));
    logoutAllButton?.addEventListener("click", (event) => openLogoutAll(event.currentTarget));
    return loadSessions(!state.loaded);
  }

  function initLoginLogs() {
    const root = document.documentElement;
    const key = "initLoginLogs";
    root.__appSettingsInit ||= new Set();
    if (root.__appSettingsInit.has(key)) return;
    const tbody = document.getElementById("login-logs-body");
    if (!tbody) return;
    root.__appSettingsInit.add(key);
    const refreshButton = document.getElementById("refresh-login-logs-button");
    const status = document.getElementById("login-logs-status");
    let loading = false;

    function emptyRow(message) {
      const row = element("tr");
      const cell = element("td", "table-empty", message);
      cell.colSpan = 5;
      row.append(cell);
      return row;
    }
    function skeletonLine(className) {
      const line = element("span", "skeleton skeleton-table-line " + className);
      line.setAttribute("aria-hidden", "true");
      return line;
    }
    function loadingRows() {
      const fragment = document.createDocumentFragment();
      for (let index = 0; index < 4; index += 1) {
        const row = element("tr", "session-skeleton-row login-log-skeleton-row");
        row.setAttribute("aria-hidden", "true");
        for (const className of ["is-time", "is-ip", "is-device", "is-result", "is-reason"]) {
          const cell = element("td");
          cell.append(skeletonLine(className));
          row.append(cell);
        }
        fragment.append(row);
      }
      return fragment;
    }
    function normalizeLogs(payload) {
      return payload && Array.isArray(payload.logs) ? payload.logs : [];
    }
    function resultLabel(entry) {
      if (entry.success === true || entry.result === "success" || entry.status === "success") return "成功";
      if (entry.success === false || entry.result === "failed" || entry.result === "failure" || entry.status === "failed") return "失败";
      return "未知";
    }
    function render(logs) {
      tbody.replaceChildren();
      if (logs.length === 0) { tbody.append(emptyRow("暂无登录日志")); return; }
      for (const entry of logs) {
        const row = element("tr", "login-log-row");
        const result = resultLabel(entry);
        const time = entry.time || entry.created_at || entry.timestamp || "未知";
        const ip = entry.ip || "未知";
        const ua = entry.user_agent || entry.userAgent || "";
        const reason = entry.reason || entry.message || (result === "成功" ? "登录成功" : "未提供原因");
        const browserCell = element("td", "device-cell");
        browserCell.append(element("div", "device-name-line", browserLabel(ua)), element("div", "device-meta login-log-user-agent", ua || "User-Agent 未记录"));
        const resultCell = element("td");
        resultCell.append(element("span", `login-result ${result === "成功" ? "is-success" : result === "失败" ? "is-failure" : ""}`, result));
        row.append(element("td", "time-cell", time), element("td", "mono-cell", ip), browserCell, resultCell, element("td", "login-log-reason", reason));
        tbody.append(row);
      }
    }
    async function load(showLoading) {
      if (loading) return;
      loading = true;
      tbody.setAttribute("aria-busy", "true");
      const stopRefresh = refreshButton ? window.AppToast.busy(refreshButton, "刷新中") : () => {};
      if (showLoading) tbody.replaceChildren(loadingRows());
      try {
        const payload = await requestJSON("/api/login-logs", { headers: { Accept: "application/json" } });
        render(normalizeLogs(payload));
      } catch (error) {
        if (error.message !== "unauthorized") {
          if (showLoading) tbody.replaceChildren();
          setStatus(status, "加载登录日志失败，请稍后重试", "error");
        }
      } finally {
        loading = false;
        tbody.removeAttribute("aria-busy");
        stopRefresh();
      }
    }
    refreshButton?.addEventListener("click", () => load(false));
    return load(true);
  }

  const tabInitializers = {
    security: { ready: () => document.getElementById("config-form"), init: () => initConfig() },
    cache: { ready: () => document.getElementById("navigation-cache-enabled"), init: () => initNavigationCache() },
    site: { ready: () => document.getElementById("site-form"), init: () => initSite() },
    devices: { ready: () => document.getElementById("sessions-body"), init: () => initSessions() },
    "login-logs": { ready: () => document.getElementById("login-logs-body"), init: () => initLoginLogs() }
  };
  const tabPromises = new Map();

  function initTab(tab) {
    const key = tab === "loginLogs" ? "login-logs" : tab;
    if (tabPromises.has(key)) return tabPromises.get(key);
    const target = tabInitializers[key];
    if (!target) return Promise.resolve();
    // A lazy-loaded panel may not have been inserted yet; do not consume its one-time initialization.
    if (!target.ready()) return Promise.resolve();
    const promise = Promise.resolve(target.init());
    tabPromises.set(key, promise);
    return promise;
  }

  window.AppSettings = Object.freeze({ initTab });
  initSidebar();
  ensureLoginLogsNavigation();
  if (document.body?.classList?.contains("settings-page")) loadSiteMetadata();
  // Full-page settings documents self-initialize; the homepage modal calls initTab for its active tab.
  if (document.body?.classList?.contains("settings-page")) {
    if (document.getElementById("config-form")) initTab("security");
    if (document.getElementById("navigation-cache-enabled")) initTab("cache");
    if (document.getElementById("site-form")) initTab("site");
    if (document.getElementById("sessions-body")) initTab("devices");
    if (document.getElementById("login-logs-body")) initTab("login-logs");
  }
})();

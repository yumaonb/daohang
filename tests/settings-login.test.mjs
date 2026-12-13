import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const sources = Object.fromEntries(await Promise.all(["settings", "login"].map(async (name) => [
  name, await readFile(new URL(`../web/${name}.js`, import.meta.url), "utf8")
])));

function node(textContent = "") {
  return {
    textContent, value: "", checked: false, disabled: false, listeners: {}, children: [], attributes: {}, className: "",
    classList: { toggle() {}, contains(name) { return this.owner?.className?.split(/\s+/).includes(name) || false; } },
    setAttribute(name, value) { this.attributes[name] = value; }, removeAttribute(name) { delete this.attributes[name]; }, focus() {},
    append(...items) { this.children.push(...items); }, replaceChildren(...items) { this.children = [...items]; }, querySelector(selector) { if (selector === ".drawer-panel") return this.panel || (this.panel = node()); return null; },
    addEventListener(name, handler) { this.listeners[name] = handler; },
    async dispatch(name, event = {}) { await this.listeners[name]?.({ preventDefault() {}, currentTarget: this, ...event }); }
  };
}

function setup(script, { ids = [], requestJSON, fetch, cacheState = {}, session = new Map(), settingsPage = true } = {}) {
  const elements = Object.fromEntries(ids.map((id) => [id, node()]));
  for (const item of Object.values(elements)) item.classList.owner = item;
  const body = node();
  body.className = settingsPage ? "settings-page" : "";
  body.classList.owner = body;
  const createElement = () => { const item = node(); item.classList.owner = item; return item; };
  const brands = [node(), node()];
  const page = node("站点设置");
  const document = {
    title: "Default", body, getElementById: (id) => elements[id] || null,
    createElement, createDocumentFragment: () => createElement(),
    querySelectorAll: (selector) => selector === ".settings-nav" ? [] : brands, querySelector: () => page,
    documentElement: { __appSettingsInit: new Set() }, addEventListener() {}
  };
  const state = { persistent: false, retained: false, storageAvailable: true, storageError: null, ...cacheState };
  const subscribers = [];
  const requests = [];
  const redirects = [];
  const toasts = [];
  const events = {};
  const data = {
    isPersistent: () => state.persistent, getStatus: () => ({ ...state }),
    subscribe: (listener) => { subscribers.push(listener); return () => {}; },
    async setPersistence(value) { state.persistent = value; state.retained = false; },
    async clear() { state.retained = false; }
  };
  const window = {
    NavAPI: {
      requestJSON: async (url, options) => { requests.push({ url, options }); return requestJSON?.(url, options); },
      site: async () => { requests.push({ url: "/api/site" }); return requestJSON?.("/api/site"); },
      updateSiteCache: () => {},
      fetch: async (...args) => fetch(...args)
    }, NavData: data,
    AppToast: { busy: () => () => {}, show: (message, kind) => toasts.push({ message, kind }) },
    sessionStorage: {
      getItem: (key) => session.get(key) ?? null,
      removeItem: (key) => session.delete(key),
      setItem: (key, value) => session.set(key, String(value))
    },
    location: { replace: (url) => redirects.push(url) },
    addEventListener: (name, handler) => { events[name] = handler; }
  };
  vm.runInNewContext(sources[script], { window, document, TextEncoder, setTimeout });
  return { elements, brands, document, window, state, data, requests, redirects, events, toasts, session,
    emit(event) { subscribers.forEach((listener) => listener(event)); }
  };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("login page does not request public metadata before login", async () => {
  const app = setup("login", {
    ids: ["login-form", "password", "login-button", "status"],
    requestJSON: () => ({ siteTitle: "新导航", passwordEnabled: false })
  });
  await settle();
  assert.equal(app.requests.length, 0);
  assert.deepEqual(app.redirects, []);
});

test("login page shows a one-time toast after an unauthenticated redirect", async () => {
  const session = new Map([["navigation-auth-redirect-notice", "1"]]);
  const app = setup("login", {
    ids: ["login-form", "password", "login-button", "status"],
    session
  });
  assert.deepEqual(app.toasts, [{
    message: "检测到未登录，已跳转至登录页面。",
    kind: "info"
  }]);
  assert.equal(session.has("navigation-auth-redirect-notice"), false);
  assert.equal(app.elements.status.textContent, "");
});

test("login posts immediately without waiting for metadata and redirects on success", async () => {
  const calls = [];
  const app = setup("login", {
    ids: ["login-form", "password", "login-button", "status"],
    fetch: async (url, options) => { calls.push({ url, options }); return { ok: true }; }
  });
  app.elements.password.value = "secret";
  await app.elements["login-form"].dispatch("submit");
  assert.equal(calls[0].url, "/api/login");
  assert.equal(JSON.parse(calls[0].options.body).password, "secret");
  assert.deepEqual(app.redirects, ["/"]);
});

test("passwordless sites redirect home only after the login endpoint confirms", async () => {
  const app = setup("login", {
    ids: ["login-form", "password", "login-button", "status"],
    fetch: async () => ({
      ok: false,
      status: 400,
      json: async () => ({ error: "访问密码未启用" })
    })
  });
  await app.elements["login-form"].dispatch("submit");
  assert.deepEqual(app.redirects, ["/"]);
  assert.equal(app.toasts.length, 0);
});

test("login password visibility toggle switches input type and accessible label", async () => {
  const app = setup("login", {
    ids: ["login-form", "password", "password-toggle-button", "login-button", "status"],
    requestJSON: () => ({ siteTitle: "导航", passwordEnabled: true })
  });
  const password = app.elements.password;
  const toggle = app.elements["password-toggle-button"];
  let prevented = false;
  await toggle.dispatch("pointerdown", { isPrimary: true, preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  password.type = "password";
  await toggle.dispatch("click");
  assert.equal(password.type, "text");
  assert.equal(toggle.attributes["aria-label"], "隐藏密码");
  assert.equal(toggle.attributes["aria-pressed"], "true");
  await toggle.dispatch("click");
  assert.equal(password.type, "password");
  assert.equal(toggle.attributes["aria-label"], "显示密码");
  assert.equal(toggle.attributes["aria-pressed"], "false");
});

test("settings uses camelCase metadata, then confirmed config titles on load and save", async () => {
  let resolveMetadata;
  const app = setup("settings", {
    ids: ["site-form", "site-title", "save-site-button", "site-status"],
    requestJSON: (url, options) => {
      if (url === "/api/site") return new Promise((resolve) => { resolveMetadata = resolve; });
      return { site_title: options?.method === "POST" ? "服务器确认标题" : "当前配置标题" };
    }
  });
  await settle();
  assert.equal(app.document.title, "站点设置 · 当前配置标题");
  assert.equal(app.elements["site-title"].value, "当前配置标题");
  app.elements["site-title"].value = "提交标题";
  await app.elements["site-form"].dispatch("submit");
  assert.equal(app.elements["site-title"].value, "服务器确认标题");
  assert.equal(app.document.title, "站点设置 · 服务器确认标题");
  assert.ok(app.brands.every((brand) => brand.textContent === "服务器确认标题"));
  resolveMetadata({ siteTitle: "过期公开标题", passwordEnabled: true });
  await settle();
  assert.equal(app.document.title, "站点设置 · 服务器确认标题");
  assert.ok(app.requests.every(({ url }) => url !== "/api/data"));
});

test("settings applies camelCase metadata without a site form", async () => {
  const app = setup("settings", { requestJSON: () => ({ siteTitle: "公开标题", passwordEnabled: true }) });
  await settle();
  assert.equal(app.document.title, "站点设置 · 公开标题");
});

test("cache controls follow asynchronous status updates and do not refill after clear", async () => {
  const app = setup("settings", {
    ids: ["navigation-cache-enabled", "clear-navigation-cache", "navigation-cache-status"],
    cacheState: { persistent: true }, requestJSON: () => ({ siteTitle: "导航" })
  });
  const status = app.elements["navigation-cache-status"];
  assert.doesNotMatch(status.textContent, /没有|未保留/);
  app.state.retained = true;
  app.emit({ type: "status", reason: "initialized" });
  assert.equal(status.textContent, "");
  assert.equal(app.toasts.length, 0);
  app.state.persistent = false;
  app.emit({ type: "cleared", reason: "persistence-off" });
  assert.equal(app.elements["navigation-cache-enabled"].checked, false);
  app.data.clear = async (reason) => {
    assert.equal(reason, "settings");
    app.state.retained = false;
    app.emit({ type: "cleared", reason });
  };
  const toastCount = app.toasts.length;
  await app.elements["clear-navigation-cache"].dispatch("click");
  assert.equal(status.textContent, "");
  assert.deepEqual(app.toasts.slice(toastCount), [{
    message: "本机导航数据已清除，点击刷新可重新加载。",
    kind: "success"
  }]);
  assert.ok(app.requests.every(({ url }) => url !== "/api/data"));
});

test("resolved clear and disable operations with storageError never report successful deletion", async () => {
  const app = setup("settings", {
    ids: ["navigation-cache-enabled", "clear-navigation-cache", "navigation-cache-status"],
    cacheState: { persistent: true }, requestJSON: () => ({})
  });
  app.data.clear = async () => { app.state.storageError = new Error("IndexedDB failed"); };
  await app.elements["clear-navigation-cache"].dispatch("click");
  const status = app.elements["navigation-cache-status"];
  assert.equal(status.textContent, "");
  assert.match(app.toasts.at(-1).message, /未确认/);
  assert.doesNotMatch(app.toasts.at(-1).message, /已清除/);
  assert.equal(app.toasts.at(-1).kind, "error");
  assert.equal(app.toasts.length, 1);
  app.elements["navigation-cache-enabled"].checked = false;
  await app.elements["navigation-cache-enabled"].dispatch("change");
  assert.equal(status.textContent, "");
  assert.match(app.toasts.at(-1).message, /未确认/);
  assert.doesNotMatch(app.toasts.at(-1).message, /已清除/);
  assert.equal(app.toasts.length, 2);
  assert.ok(app.toasts.every(({ kind }) => kind === "error"));
});

test("cache storage warnings use deduplicated toasts and clearing never reports success", async () => {
  const app = setup("settings", {
    ids: ["navigation-cache-enabled", "clear-navigation-cache", "navigation-cache-status"],
    cacheState: { storageAvailable: false }, requestJSON: () => ({})
  });
  assert.equal(app.toasts.length, 1);
  assert.equal(app.toasts[0].kind, "error");
  app.emit({ type: "error", reason: "storage" });
  app.events.focus();
  app.events.pageshow();
  assert.equal(app.toasts.length, 1);
  assert.equal(app.elements["navigation-cache-status"].textContent, "");

  await app.elements["clear-navigation-cache"].dispatch("click");
  assert.equal(app.toasts.length, 2);
  assert.equal(app.toasts[1].kind, "error");
  assert.doesNotMatch(app.toasts[1].message, /已清除/);
  assert.equal(app.toasts.some(({ kind }) => kind === "success"), false);
});

test("login errors use the right-side toast without inline status", async () => {
  const app = setup("login", {
    ids: ["login-form", "password", "login-button", "status"],
    requestJSON: () => ({ passwordEnabled: true }),
    fetch: async () => ({ ok: false, json: async () => ({ error: "密码错误" }) })
  });
  await app.elements["login-form"].dispatch("submit");
  assert.equal(app.elements.status.textContent, "");
  assert.deepEqual(app.toasts, [{ message: "密码错误", kind: "error" }]);
});


test("settings exposes the login log API and idempotent tab contract", () => {
  assert.match(sources.settings, /window\.AppSettings = Object\.freeze\(\{ initTab \}\)/);
  assert.match(sources.settings, /"login-logs": \{ ready: \(\) => document\.getElementById\("login-logs-body"\), init: \(\) => initLoginLogs\(\) \}/);
  assert.match(sources.settings, /requestJSON\("\/api\/login-logs"/);
  assert.match(sources.settings, /payload && Array\.isArray\(payload\.logs\)/);
  assert.match(sources.settings, /payload\.login_log_limit = logLimit/);
  assert.match(sources.settings, /LOGIN_LOG_LIMIT_MAX = 1000/);
  assert.match(sources.settings, /DEFAULT_LOGIN_LOG_LIMIT = 100/);
  assert.match(sources.settings, /root\.__appSettingsInit\.has\(key\)/);
});

test("settings HTML has retention validation and login log data columns", async () => {
  const [security, devices, logs] = await Promise.all([
    readFile(new URL("../web/settings.html", import.meta.url), "utf8"),
    readFile(new URL("../web/settings-devices.html", import.meta.url), "utf8"),
    readFile(new URL("../web/settings-login-logs.html", import.meta.url), "utf8")
  ]);
  for (const page of [security, devices, logs]) assert.match(page, /href="\/settings\/login-logs"/);
  assert.match(sources.settings, /function ensureLoginLogsNavigation\(\)/);
  assert.match(security, /id="login-log-limit"[^>]*value="100"/);
  assert.match(security, /id="login-log-limit-error"/);
  assert.match(logs, /id="login-logs-body"/);
  for (const label of ["时间", "IP 地址", "User-Agent", "结果", "原因"]) assert.ok(logs.includes(label), label);
});


test("settings saves login log retention through config and keeps operation notices in toast", async () => {
  const calls = [];
  const app = setup("settings", {
    ids: ["config-form", "session-timeout", "password-enabled", "login-log-limit", "save-config-button", "config-status", "session-timeout-error", "login-log-limit-error", "login-log-limit-hint"],
    requestJSON: (url, options) => {
      calls.push({ url, options });
      if (options?.method === "POST") return { session_timeout_days: 7, password_enabled: true, login_log_limit: 100 };
      return { session_timeout_days: 7, password_enabled: true, login_log_limit: 100 };
    }
  });
  await settle();
  assert.equal(app.elements["login-log-limit"].value, "100");
  app.elements["session-timeout"].value = "7";
  app.elements["login-log-limit"].value = "250";
  await app.elements["config-form"].dispatch("submit");
  const posted = calls.find(({ options }) => options?.method === "POST");
  assert.equal(JSON.parse(posted.options.body).login_log_limit, 250);
  assert.equal(app.elements["config-status"].textContent, "");
  assert.equal(app.toasts.at(-1).kind, "success");
});


test("settings lazily initializes login logs only when its tab is selected", async () => {
  const rows = [{ time: "2026-12-13 10:00", ip: "192.0.2.5", user_agent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0", success: false, reason: "密码错误" }];
  const app = setup("settings", {
    settingsPage: false,
    ids: ["login-logs-body", "refresh-login-logs-button", "login-logs-status"],
    requestJSON: (url) => url === "/api/login-logs" ? { logs: rows } : { siteTitle: "导航" }
  });
  await settle();
  assert.equal(app.requests.some(({ url }) => url === "/api/login-logs"), false);
  const initPromise = app.window.AppSettings.initTab("login-logs");
  await initPromise;
  assert.equal(app.window.AppSettings.initTab("login-logs"), initPromise);
  await settle();
  assert.equal(app.requests.filter(({ url }) => url === "/api/login-logs").length, 1);
  const text = (items) => items.map((item) => item.textContent + text(item.children || [])).join(" ");
  const rendered = text(app.elements["login-logs-body"].children);
  for (const value of ["2026-12-13 10:00", "192.0.2.5", "Chrome · Windows", "失败", "密码错误", "Chrome/130.0"]) assert.ok(rendered.includes(value), value);
  assert.equal(app.elements["login-logs-body"].attributes["aria-busy"], undefined);
  assert.equal(app.toasts.length, 0);
});


test("config save failures use toast and retention validation remains field-local", async () => {
  const app = setup("settings", {
    ids: ["config-form", "session-timeout", "password-enabled", "login-log-limit", "save-config-button", "config-status", "session-timeout-error", "login-log-limit-error"],
    requestJSON: (url, options) => {
      if (options?.method === "POST") throw new Error("磁盘写入失败");
      return { session_timeout_days: 7, password_enabled: true, login_log_limit: 100 };
    }
  });
  await settle();
  app.elements["session-timeout"].value = "7";
  app.elements["login-log-limit"].value = "1001";
  await app.elements["config-form"].dispatch("submit");
  assert.match(app.elements["login-log-limit-error"].textContent, /1 至 1000/);
  assert.equal(app.elements["config-status"].textContent, "");
  assert.equal(app.requests.some(({ options }) => options?.method === "POST"), false);
  assert.equal(app.toasts.length, 0);
  app.elements["login-log-limit"].value = "200";
  await app.elements["config-form"].dispatch("submit");
  assert.equal(app.elements["config-status"].textContent, "");
  assert.deepEqual(app.toasts.at(-1), { message: "保存失败：磁盘写入失败", kind: "error" });
});

test("empty login log response renders a persistent empty state without an error toast", async () => {
  const app = setup("settings", {
    ids: ["login-logs-body", "login-logs-status"],
    requestJSON: (url) => url === "/api/login-logs" ? { logs: [] } : { siteTitle: "导航" }
  });
  await settle();
  assert.match(app.elements["login-logs-body"].children[0].children[0].textContent, /暂无登录日志/);
  assert.equal(app.elements["login-logs-status"].textContent, "");
  assert.equal(app.toasts.length, 0);
});


test("initTab does not consume an unmounted lazy tab", async () => {
  const app = setup("settings", { settingsPage: false, requestJSON: () => ({ logs: [] }) });
  await settle();
  await app.window.AppSettings.initTab("login-logs");
  app.elements["login-logs-body"] = node();
  app.elements["login-logs-body"].classList.owner = app.elements["login-logs-body"];
  await app.window.AppSettings.initTab("login-logs");
  assert.equal(app.requests.filter(({ url }) => url === "/api/login-logs").length, 1);
});


test("login log shows skeleton loading until the API resolves", async () => {
  let finish;
  const app = setup("settings", {
    ids: ["login-logs-body", "refresh-login-logs-button", "login-logs-status"],
    requestJSON: (url) => url === "/api/login-logs" ? new Promise((resolve) => { finish = resolve; }) : { siteTitle: "导航" }
  });
  assert.equal(app.elements["login-logs-body"].attributes["aria-busy"], "true");
  assert.equal(app.elements["login-logs-status"].textContent, "");
  finish({ logs: [] });
  await settle();
  assert.equal(app.elements["login-logs-body"].attributes["aria-busy"], undefined);
  assert.match(app.elements["login-logs-body"].children[0].children[0].textContent, /暂无登录日志/);
});


test("devices tab initialization is idempotent", async () => {
  const ids = ["sessions-body", "refresh-sessions-button", "logout-all-button", "sessions-status", "session-drawer", "drawer-mask", "drawer-close", "drawer-title", "drawer-body", "drawer-footer", "drawer-action"];
  const app = setup("settings", { settingsPage: false, ids, requestJSON: (url) => url === "/api/sessions" ? [] : { siteTitle: "导航" } });
  await settle();
  const first = app.window.AppSettings.initTab("devices");
  await first;
  assert.equal(app.window.AppSettings.initTab("devices"), first);
  assert.equal(app.requests.filter(({ url }) => url === "/api/sessions").length, 1);
});

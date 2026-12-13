import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const sources = Object.fromEntries(await Promise.all(["settings", "login"].map(async (name) => [
  name, await readFile(new URL(`../web/${name}.js`, import.meta.url), "utf8")
])));

function node(textContent = "") {
  return {
    textContent, value: "", checked: false, disabled: false, listeners: {},
    attributes: {}, classList: { toggle() {} },
    setAttribute(name, value) { this.attributes[name] = value; }, removeAttribute(name) { delete this.attributes[name]; }, focus() {},
    addEventListener(name, handler) { this.listeners[name] = handler; },
    async dispatch(name, event = {}) { await this.listeners[name]?.({ preventDefault() {}, ...event }); }
  };
}

function setup(script, { ids = [], requestJSON, fetch, cacheState = {}, session = new Map() } = {}) {
  const elements = Object.fromEntries(ids.map((id) => [id, node()]));
  const brands = [node(), node()];
  const page = node("站点设置");
  const document = {
    title: "Default", getElementById: (id) => elements[id] || null,
    querySelectorAll: () => brands, querySelector: () => page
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
  return { elements, brands, document, state, data, requests, redirects, events, toasts, session,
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

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, "web", file), "utf8");
const indexSource = read("index.js");
const editorSource = read("edit.js");
const settle = () => new Promise((resolve) => setImmediate(resolve));

function node(tagName = "div") {
  const item = {
    tagName, children: [], listeners: {}, attributes: {}, className: "", textContent: "", inert: false,
    dataset: {}, value: "", hidden: false, disabled: false, parentNode: null,
    setAttribute(name, value) { this.attributes[name] = String(value); },
    removeAttribute(name) { delete this.attributes[name]; },
    append(...items) {
      for (const child of items) {
        if (child.tagName === "fragment") { this.append(...child.children.slice()); continue; }
        child.remove();
        child.parentNode = this;
        this.children.push(child);
      }
    },
    insertBefore(child, reference) {
      if (child.tagName === "fragment") {
        for (const item of child.children.slice()) this.insertBefore(item, reference);
        return;
      }
      child.remove();
      child.parentNode = this;
      this.children.splice(this.children.indexOf(reference), 0, child);
    },
    replaceChildren(...items) {
      for (const child of this.children.slice()) child.remove();
      this.append(...items);
    },
    remove() {
      if (this.parentNode) {
        const siblings = this.parentNode.children;
        siblings.splice(siblings.indexOf(this), 1);
        this.parentNode = null;
      }
    },
    addEventListener(name, handler) { (this.listeners[name] ||= []).push(handler); },
    dispatch(name, event = {}) {
      for (const handler of this.listeners[name] || []) handler({ preventDefault() {}, target: this, ...event });
    },
    querySelectorAll(selector) {
      const matches = [];
      const visit = (parent) => {
        for (const child of parent.children) {
          if (selector.startsWith(".") && child.classList.contains(selector.slice(1))) matches.push(child);
          visit(child);
        }
      };
      visit(this);
      return matches;
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
    focus() {}, select() {}
  };
  item.classList = {
    contains(name) { return item.className.split(/\s+/).includes(name); },
    toggle(name, force) {
      const names = new Set(item.className.split(/\s+/).filter(Boolean));
      const add = force === undefined ? !names.has(name) : force;
      if (add) names.add(name); else names.delete(name);
      item.className = [...names].join(" ");
    },
    add(name) { this.toggle(name, true); },
    remove(name) { this.toggle(name, false); }
  };
  Object.defineProperty(item, "childNodes", { get() { return this.children; } });
  return item;
}

async function setup({ failControl = false, failScript = false, failBuild = false, navigation } = {}) {
  const faults = { failControl, failScript, failBuild };
  const elements = {};
  const body = node("body");
  const head = node("head");
  const toasts = [];
  const data = navigation || { categories: [{ name: "Tools", bookmarks: [{ name: "Example", url: "https://example.com", description: "", icon: "" }] }] };
  let loads = 0;
  const saves = [];
  let revision = 1;
  let editorLoading = false;
  const document = {
    body, head, hidden: false,
    getElementById(id) { return elements[id] ||= node(); },
    createElement(tag) {
      if (faults.failControl && editorLoading && tag === "button") throw new Error("control installation failed");
      return node(tag);
    },
    createElementNS(_namespace, tag) { return node(tag); },
    createDocumentFragment() {
      if (faults.failBuild && editorLoading) {
        faults.failBuild = false;
        throw new Error("editor build failed");
      }
      return node("fragment");
    },
    querySelector() { return null; },
    addEventListener() {}
  };
  const window = {
    document, scrollX: 0, scrollY: 0, scrollTo() {}, addEventListener() {},
    setTimeout, clearTimeout,
    localStorage: { getItem() { return null; } },
    NavAPI: { requestJSON: async () => ({}), site: async () => ({}) },
    NavData: {
      async load() { loads += 1; return data; },
      getSnapshot: () => ({ data, etag: `"v${revision}"` }),
      async save(payload, options) {
        saves.push({ payload, options });
        data.categories = JSON.parse(JSON.stringify(payload.categories));
        revision += 1;
        return data;
      },
      getStatus: () => ({ saving: false }),
      subscribe() {}
    },
    AppToast: { show(message, kind) { toasts.push({ message, kind }); }, busy: () => () => {} }
  };
  const context = vm.createContext({ window, document, URL, performance, setTimeout, clearTimeout,
    requestAnimationFrame: (callback) => setTimeout(callback, 0) });
  const append = head.append.bind(head);
  head.append = (asset) => {
    append(asset);
    queueMicrotask(() => {
      if (asset.tagName === "script") {
        if (faults.failScript) { asset.dispatch("error"); return; }
        editorLoading = true;
        vm.runInContext(editorSource, context);
      }
      asset.dispatch("load");
    });
  };
  vm.runInContext(indexSource, context);
  await settle();
  assert.equal(elements["edit-mode-button"].disabled, false, "navigation should finish loading");
  return { window, elements, body, toasts, data, faults, saves, get loads() { return loads; },
    async edit() { elements["edit-mode-button"].dispatch("click"); await settle(); },
    async refresh() { elements["refresh-navigation-button"].dispatch("click"); await settle(); }
  };
}

function assertBrowsing(app) {
  const button = app.elements["edit-mode-button"];
  assert.equal(app.body.classList.contains("is-editing"), false);
  assert.equal(app.body.querySelector(".editor-toolbar"), null);
  assert.equal(app.elements.categories.inert, false);
  assert.equal(button.disabled, false);
  assert.equal(button.classList.contains("is-loading"), false);
  assert.equal(button.attributes["aria-busy"], undefined);
  assert.equal(button.attributes["aria-pressed"], "false");
  assert.equal(button.attributes["aria-label"], "编辑导航");
  assert.equal(app.elements["refresh-navigation-button"].disabled, false);
  assert.equal(app.window.onbeforeunload, null);
  assert.equal(app.elements.status.textContent, "", "transient failures belong in AppToast");
  const bookmarks = app.data.categories.flatMap((category) => category.bookmarks);
  assert.equal(app.elements.categories.querySelectorAll(".bookmark").length, bookmarks.length);
  if (bookmarks.length) assert.equal(app.elements.categories.querySelector(".bookmark-name").textContent, bookmarks[0].name);
  assert.equal(JSON.stringify(app.window.NavigationApp.getSaved()), JSON.stringify(app.data));
  assert.equal(JSON.stringify(app.window.NavigationApp.getDraft()), JSON.stringify(app.data));
}

function assertEditing(app) {
  const button = app.elements["edit-mode-button"];
  assert.equal(app.body.classList.contains("is-editing"), true);
  assert.ok(app.body.querySelector(".editor-toolbar"));
  assert.equal(app.elements.categories.inert, false);
  assert.equal(button.disabled, false);
  assert.equal(button.classList.contains("is-loading"), false);
  assert.equal(button.attributes["aria-pressed"], "true");
  assert.equal(button.attributes["aria-label"], "退出编辑");
  assert.equal(app.body.querySelector(".button-secondary").disabled, false);
  assert.equal(app.body.querySelector(".button-ghost").disabled, false);
}

function input(node, value) {
  node.value = value;
  node.dispatch("input");
}

async function save(app) {
  app.body.querySelector(".button-primary").dispatch("click");
  await settle();
}

test("first editor entry initializes the draft and node maps before updating controls", async () => {
  const app = await setup();
  await app.edit();
  assertEditing(app);
  assert.equal(app.elements.categories.querySelectorAll(".bookmark-name-input").length, 1);
  assert.equal(app.elements.categories.querySelector(".category-name-input").value, "Tools");
  assert.equal(app.elements.categories.querySelector(".bookmark-name-input").value, "Example");
  assert.equal(app.body.querySelector(".button-primary").disabled, true);
  assert.deepEqual(app.toasts, []);
  assert.equal(app.window.onbeforeunload, null);
  await app.edit();
  assertBrowsing(app);
});

test("adding categories and editing bookmark fields saves the current draft with its ETag", async () => {
  const app = await setup();
  await app.edit();
  assertEditing(app);
  app.body.querySelector(".button-secondary").dispatch("click");
  const categoryNames = app.elements.categories.querySelectorAll(".category-name-input");
  assert.equal(categoryNames.length, 2);
  input(categoryNames[1], "New tools");
  app.elements.categories.querySelectorAll(".category-add-bookmark")[1].dispatch("click");
  input(app.elements.categories.querySelectorAll(".bookmark-name-input")[1], "New example");
  const newBookmark = app.window.NavigationApp.getDraft().categories[1].bookmarks[0];
  newBookmark.url = "https://new.example.com";
  input(app.elements.categories.querySelector(".bookmark-name-input"), "Edited example");
  assert.equal(app.body.querySelector(".button-primary").disabled, false);
  assert.equal(typeof app.window.onbeforeunload, "function");
  await save(app);
  assertBrowsing(app);
  assert.equal(app.saves.length, 1);
  assert.equal(app.saves[0].options.etag, '"v1"');
  assert.equal(app.data.categories[0].bookmarks[0].name, "Edited example");
  assert.equal(app.data.categories[1].name, "New tools");
  assert.equal(app.data.categories[1].bookmarks[0].name, "New example");
  assert.deepEqual(app.toasts, [{ message: "导航设置已保存", kind: "success" }]);
  await app.edit();
  assertEditing(app);
  assert.equal(app.elements.categories.querySelectorAll(".category-name-input")[1].value, "New tools");
  input(app.elements.categories.querySelector(".category-name-input"), "Updated tools");
  await save(app);
  assertBrowsing(app);
  assert.equal(app.saves[1].options.etag, '"v2"');
});

test("cancel and the header edit toggle discard unsaved changes and allow re-entry", async () => {
  const app = await setup();
  for (const cancelViaToolbar of [true, false]) {
    await app.edit();
    assertEditing(app);
    input(app.elements.categories.querySelector(".bookmark-name-input"), "Unsaved example");
    app.body.querySelector(".button-secondary").dispatch("click");
    if (cancelViaToolbar) app.body.querySelector(".button-ghost").dispatch("click");
    else await app.edit();
    assertBrowsing(app);
    assert.equal(app.data.categories.length, 1);
    assert.equal(app.data.categories[0].bookmarks[0].name, "Example");
  }
  assert.deepEqual(app.saves, []);
  assert.deepEqual(app.toasts, []);
});

test("an empty navigation can enter editing and save its first category", async () => {
  const app = await setup({ navigation: { categories: [] } });
  await app.edit();
  assertEditing(app);
  app.body.querySelector(".button-secondary").dispatch("click");
  assert.equal(app.elements.categories.querySelectorAll(".category-name-input").length, 1);
  await save(app);
  assertBrowsing(app);
  assert.equal(app.data.categories[0].name, "新分类 1");
});

test("editor build failure rolls back to browsing and supports retry without reloading", async () => {
  const app = await setup({ failBuild: true });
  await app.edit();
  assertBrowsing(app);
  assert.equal(app.toasts.length, 1);
  assert.equal(app.toasts[0].kind, "error");
  assert.match(app.toasts[0].message, /编辑模式暂不可用，已返回浏览模式/);
  assert.match(app.toasts[0].message, /editor build failed/);
  assert.doesNotMatch(app.toasts[0].message, /刷新页面/);
  await app.refresh();
  assert.equal(app.loads, 2);
  assertBrowsing(app);
  await app.edit();
  assertEditing(app);
  await app.edit();
  assertBrowsing(app);
});

test("a partial control-installation failure also rolls back instead of trapping the page", async () => {
  const app = await setup({ failControl: true });
  await app.edit();
  assertBrowsing(app);
  assert.match(app.toasts[0].message, /control installation failed/);
  await app.edit();
  assertBrowsing(app);
  assert.equal(app.toasts.length, 2);
});

test("editor script loading failure leaves navigation usable and releases the edit button", async () => {
  const app = await setup({ failScript: true });
  await app.edit();
  assertBrowsing(app);
  assert.match(app.toasts[0].message, /编辑模式加载失败/);
  await app.edit();
  assertBrowsing(app);
  assert.equal(app.toasts.length, 2);
});

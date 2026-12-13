(() => {
  "use strict";

  const elements = {
    categories: document.getElementById("categories"),
    status: document.getElementById("status"),
    refresh: document.getElementById("refresh-navigation-button"),
    logout: document.getElementById("logout-button"),
    settingsTrigger: document.getElementById("settings-trigger"),
    settingsModal: document.getElementById("settings-modal"),
    settingsModalContent: document.getElementById("settings-modal-content"),
    settingsModalLoading: document.getElementById("settings-modal-loading"),
    settingsModalClose: document.getElementById("settings-modal-close"),
    settingsModalBackdrop: document.getElementById("settings-modal-backdrop"),
    search: document.getElementById("search-input"),
    searchForm: document.getElementById("search-form"),
    searchEngine: document.getElementById("search-engine"),
    searchSubmit: document.getElementById("search-submit"),
    editButton: document.getElementById("edit-mode-button"),
    categoryMenu: document.getElementById("category-menu-button"),
    categorySidebar: document.getElementById("category-sidebar"),
    categorySidebarBackdrop: document.getElementById("category-sidebar-backdrop"),
    categoryNav: document.getElementById("category-nav"),
    backToTop: document.getElementById("back-to-top")
  };

  const state = {
    saved: { categories: [] },
    draft: { categories: [] },
    loaded: false,
    sessionVerified: false,
    editing: false,
    loadingEditor: false,
    editorPromise: null,
    settingsPromise: null,
    sessionVerification: null,
    settingsLoaded: false,
    settingsPagePromises: new Map(),
    settingsTabPromises: new Map(),
    settingsLoadedViews: new Set(),
    settingsActiveTab: "security",
    settingsCloseTimer: 0,
    editETag: null,
    viewETag: null,
    cleared: false,
    dataNotice: "",
    bookmarkMeta: new WeakMap(),
    renderJob: null,
    renderHandle: 0,
    renderHandleKind: ""
  };

  const READ_ONLY_BOOKMARKS_PER_TASK = 240;
  const READ_ONLY_CATEGORIES_PER_TASK = 8;
  const READ_ONLY_TASK_BUDGET_MS = 10;
  const SEARCH_ENGINE_STORAGE_KEY = "navigation-search-engine";
  const SEARCH_ENGINES = Object.freeze({
    bing: {
      label: "Bing",
      endpoint: "https://www.bing.com/search?q="
    },
    google: {
      label: "Google",
      endpoint: "https://www.google.com/search?q="
    },
    bilibili: {
      label: "Bilibili",
      endpoint: "https://search.bilibili.com/all?keyword="
    },
    baidu: {
      label: "百度",
      endpoint: "https://www.baidu.com/s?wd="
    },
    github: {
      label: "GitHub",
      endpoint: "https://github.com/search?q="
    }
  });

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function createNavigationSkeleton() {
    const fragment = document.createDocumentFragment();
    for (let categoryIndex = 0; categoryIndex < 3; categoryIndex += 1) {
      const section = element("section", "category category-skeleton");
      section.setAttribute("aria-hidden", "true");

      const head = element("div", "category-head");
      head.append(
        element("span", "skeleton skeleton-category-title"),
        element("span", "skeleton skeleton-category-count")
      );

      const list = element("div", "bookmarks");
      for (let bookmarkIndex = 0; bookmarkIndex < 6; bookmarkIndex += 1) {
        const card = element("div", "bookmark skeleton-bookmark");
        const copy = element("span", "bookmark-text");
        copy.append(
          element("span", "skeleton skeleton-bookmark-name"),
          element("span", "skeleton skeleton-bookmark-description")
        );
        card.append(copy);
        list.append(card);
      }

      section.append(head, list);
      fragment.append(section);
    }
    return fragment;
  }

  function cloneNavigation(value) {
    const source = value && Array.isArray(value.categories) ? value.categories : [];
    return {
      categories: source.map((category) => ({
        name: String(category.name || ""),
        bookmarks: (Array.isArray(category.bookmarks) ? category.bookmarks : []).map((bookmark) => ({
          name: String(bookmark.name || ""),
          url: String(bookmark.url || ""),
          description: String(bookmark.description || ""),
          icon: String(bookmark.icon || "")
        }))
      }))
    };
  }

  function navigationKey(value) {
    return JSON.stringify(cloneNavigation(value));
  }

  function isDirty() {
    return state.editing && navigationKey(state.draft) !== navigationKey(state.saved);
  }

  function analyzeURL(value) {
    try {
      const url = new URL(value);
      const safe = (url.protocol === "http:" || url.protocol === "https:") && url.hostname
        ? url.href
        : "";
      return {
        safe: safe,
        host: url.host
      };
    } catch {
      return {
        safe: "",
        host: ""
      };
    }
  }

  function hostOf(value) {
    return analyzeURL(value).host;
  }

  function safeURL(value) {
    return analyzeURL(value).safe;
  }

  function readOnlyBookmarkMeta(bookmark) {
    const cached = state.bookmarkMeta.get(bookmark);
    if (cached) return cached;

    const details = analyzeURL(bookmark.url);
    const meta = {
      safeURL: details.safe,
      host: details.host
    };
    state.bookmarkMeta.set(bookmark, meta);
    return meta;
  }

  function setStatus(message, kind) {
    elements.status.textContent = "";
    elements.status.className = "status";
    if (message) window.AppToast.show(message, kind || "info");
  }

  function updateBeforeUnload(changed) {
    const hasChanges = typeof changed === "boolean" ? changed : isDirty();
    window.onbeforeunload = hasChanges ? () => true : null;
  }

  function syncEditButton() {
    const label = state.editing ? "退出编辑" : "编辑导航";
    elements.editButton.title = label;
    elements.editButton.setAttribute("aria-label", label);
    elements.editButton.setAttribute("aria-pressed", state.editing ? "true" : "false");
    if (state.loadingEditor) {
      elements.editButton.disabled = true;
      return;
    }
    elements.editButton.disabled = !state.loaded;
  }

  function setIconButtonLoading(button, loading) {
    button.classList.toggle("is-loading", loading);
    button.disabled = loading;
    if (loading) button.setAttribute("aria-busy", "true");
    else button.removeAttribute("aria-busy");
  }

  function syncChrome(changed) {
    syncSearchAction();
    syncEditButton();
    document.body.classList.toggle("is-editing", state.editing);
    updateBeforeUnload(changed);
    elements.refresh.disabled = state.editing || window.NavData.getStatus().saving;
  }

  function adoptNavigation(data) {
    const snapshot = window.NavData.getSnapshot();
    state.saved = cloneNavigation(snapshot ? snapshot.data : data);
    state.draft = cloneNavigation(state.saved);
    state.viewETag = snapshot?.etag || null;
    state.loaded = true;
    state.cleared = false;
    renderReadOnly();
    syncChrome();
  }

  function syncDataStatus() {
    const cache = window.NavData.getStatus();
    const notice = cache.storageError
      ? "本机未能保留导航副本，导航仍可正常使用。"
      : cache.lastError && cache.hasData
        ? "暂时无法连接服务器，正在显示已保存的导航。"
        : "";
    if (!state.cleared && notice && notice !== state.dataNotice) {
      window.AppToast.show(notice, cache.storageError ? "error" : "info");
    }
    state.dataNotice = notice;
  }

  function clearView() {
    state.cleared = true;
    state.loaded = false;
    if (state.editing) window.NavigationEditor?.reset?.();
    state.editing = false;
    state.saved = { categories: [] };
    state.draft = { categories: [] };
    state.viewETag = null;
    state.editETag = null;
    cancelReadOnlyRender();
    elements.categories.replaceChildren();
    elements.categoryNav.replaceChildren();
    syncChrome(false);
    state.dataNotice = "";
  }

  function selectedSearchEngine() {
    return SEARCH_ENGINES[elements.searchEngine.value] || SEARCH_ENGINES.bing;
  }

  function syncSearchAction() {
    const engine = selectedSearchEngine();
    elements.searchSubmit.disabled = false;
    elements.searchSubmit.setAttribute("aria-label", "使用 " + engine.label + " 搜索");
    elements.searchSubmit.title = "使用 " + engine.label + " 搜索";
  }

  function restoreSearchEngine() {
    let saved = "";
    try {
      saved = window.localStorage.getItem(SEARCH_ENGINE_STORAGE_KEY) || "";
    } catch {
      saved = "";
    }
    if (SEARCH_ENGINES[saved]) elements.searchEngine.value = saved;
    else elements.searchEngine.value = "bing";
    syncSearchAction();
  }

  function setSidebarOpen(open, restoreFocus) {
    elements.categorySidebar.hidden = !open;
    elements.categorySidebarBackdrop.hidden = !open;
    elements.categoryMenu.setAttribute("aria-expanded", open ? "true" : "false");
    elements.categoryMenu.setAttribute("aria-label", open ? "关闭分类导航" : "打开分类导航");
    elements.categoryMenu.title = open ? "关闭分类导航" : "分类导航";
    document.body.classList.toggle("has-sidebar-open", open);

    if (open) {
      requestAnimationFrame(() => {
        elements.categoryNav.focus({ preventScroll: true });
      });
    } else if (restoreFocus) {
      elements.categoryMenu.focus({ preventScroll: true });
    }
  }

  function buildCategoryNavigation() {
    elements.categoryNav.replaceChildren();
    if (state.saved.categories.length === 0) {
      elements.categoryNav.append(element("p", "category-nav-empty", "还没有分类"));
      return;
    }

    const fragment = document.createDocumentFragment();
    state.saved.categories.forEach((category, index) => {
      const button = element("button", "category-nav-link");
      button.type = "button";
      const name = element("span", "category-nav-name", category.name || "未命名分类");
      button.append(name);
      button.addEventListener("click", () => {
        setSidebarOpen(false, false);
        jumpToCategory(index);
      });
      fragment.append(button);
    });
    elements.categoryNav.append(fragment);
  }

  function jumpToCategory(index, attempt) {
    const sections = Array.from(elements.categories.querySelectorAll(":scope > .category"))
      .filter((section) => !section.classList.contains("drag-placeholder"));
    const section = sections[index];
    if (!section) {
      if ((attempt || 0) < 60) {
        requestAnimationFrame(() => jumpToCategory(index, (attempt || 0) + 1));
      }
      return;
    }

    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    section.scrollIntoView({
      behavior: reduceMotion ? "auto" : "smooth",
      block: "start"
    });
  }

  function updateBackToTop() {
    elements.backToTop.hidden = window.scrollY <= 320;
  }

  function cancelReadOnlyRender() {
    if (state.renderHandle) {
      if (state.renderHandleKind === "idle" && window.cancelIdleCallback) {
        window.cancelIdleCallback(state.renderHandle);
      } else {
        window.clearTimeout(state.renderHandle);
      }
    }
    state.renderHandle = 0;
    state.renderHandleKind = "";
    state.renderJob = null;
  }

  function createReadOnlyCategory(category, index, target) {
    const section = element("section", "category");
    section.id = "category-" + (index + 1);
    const head = element("div", "category-head");
    const categoryName = element("h2", "", category.name || "未命名分类");
    const categoryCount = element("span", "category-count", category.bookmarks.length + " 个站点");
    head.append(categoryName, categoryCount);
    section.append(head);

    const list = element("div", "bookmarks");
    const empty = element("div", "empty compact", "此分类还没有书签");
    empty.hidden = category.bookmarks.length > 0;
    list.append(empty);
    section.append(list);
    target.append(section);
    const context = {
      section,
      empty,
      list
    };
    return context;
  }

  function createReadOnlyBookmark(bookmark) {
    const meta = readOnlyBookmarkMeta(bookmark);
    const card = element(meta.safeURL ? "a" : "div", "bookmark");
    if (meta.safeURL) {
      card.href = meta.safeURL;
    } else {
      card.classList.add("is-disabled");
      card.title = "站点地址无效";
    }
    const copy = element("span", "bookmark-text");
    copy.append(element("span", "bookmark-name", bookmark.name || "未命名站点"));
    copy.append(element(
      "span",
      bookmark.description ? "bookmark-description" : "bookmark-description is-empty",
      bookmark.description || "暂无介绍"
    ));
    copy.append(element("span", "bookmark-host", meta.host || "地址未设置"));
    card.append(copy);
    return card;
  }

  function renderReadOnlyChunk(job, deadline) {
    if (state.renderJob !== job) return true;

    const startedAt = performance.now();
    const initialBudget = Math.min(
      READ_ONLY_TASK_BUDGET_MS,
      deadline && !deadline.didTimeout ? deadline.timeRemaining() : READ_ONLY_TASK_BUDGET_MS
    );
    let bookmarksAdded = 0;
    let categoriesAdded = 0;

    while (job.categoryIndex < job.categories.length) {
      const category = job.categories[job.categoryIndex];
      if (!job.currentCategory) {
        job.currentCategory = createReadOnlyCategory(category, job.categoryIndex, job.stage);
        categoriesAdded += 1;
      }

      const categoryNodes = job.currentCategory;
      const remainingBookmarks = category.bookmarks.length - job.bookmarkIndex;
      if (remainingBookmarks > 0) {
        const fragment = document.createDocumentFragment();
        const count = Math.min(
          remainingBookmarks,
          READ_ONLY_BOOKMARKS_PER_TASK - bookmarksAdded
        );
        for (let index = 0; index < count; index += 1) {
          const bookmark = category.bookmarks[job.bookmarkIndex];
          const card = createReadOnlyBookmark(bookmark);
          fragment.append(card);
          job.bookmarkIndex += 1;
        }
        categoryNodes.list.insertBefore(fragment, categoryNodes.empty);
        bookmarksAdded += count;
      }

      if (job.bookmarkIndex >= category.bookmarks.length) {
        job.categoryIndex += 1;
        job.bookmarkIndex = 0;
        job.currentCategory = null;
      }

      if (categoriesAdded >= READ_ONLY_CATEGORIES_PER_TASK ||
          bookmarksAdded >= READ_ONLY_BOOKMARKS_PER_TASK ||
          (bookmarksAdded > 0 && performance.now() - startedAt >= initialBudget)) {
        break;
      }
    }
    // Commit this batch now so large navigations appear progressively.
    if (job.stage.childNodes.length) elements.categories.append(job.stage);
    return job.categoryIndex >= job.categories.length;
  }

  function scheduleReadOnlyChunk(job) {
    const run = (deadline) => {
      state.renderHandle = 0;
      state.renderHandleKind = "";
      if (state.renderJob !== job) return;
      const done = renderReadOnlyChunk(job, deadline);
      if (done) {
        finishReadOnlyRender(job);
      } else {
        scheduleReadOnlyChunk(job);
      }
    };

    if (typeof window.requestIdleCallback === "function") {
      state.renderHandleKind = "idle";
      state.renderHandle = window.requestIdleCallback(run, { timeout: 100 });
      return;
    }

    state.renderHandleKind = "timeout";
    state.renderHandle = window.setTimeout(() => {
      run({
        didTimeout: true,
        timeRemaining: () => 8
      });
    }, 16);
  }

  function finishReadOnlyRender(job) {
    if (state.renderJob !== job) return;
    state.renderJob = null;
    state.renderHandle = 0;
    state.renderHandleKind = "";

    if (typeof job.onComplete === "function") job.onComplete();
  }

  function renderReadOnly(options) {
    const onComplete = options && typeof options.onComplete === "function"
      ? options.onComplete
      : null;
    cancelReadOnlyRender();
    buildCategoryNavigation();
    elements.categories.replaceChildren();
    const sourceCategories = state.saved.categories;
    if (sourceCategories.length === 0) {
      elements.categories.replaceChildren(
        element("div", "empty", "还没有导航数据。点击“编辑导航”开始添加分类和站点。")
      );
      if (onComplete) onComplete();
      return;
    }

    const stage = document.createDocumentFragment();
    const job = {
      categories: sourceCategories,
      categoryIndex: 0,
      bookmarkIndex: 0,
      currentCategory: null,
      stage,
      onComplete
    };
    state.renderJob = job;
    const done = renderReadOnlyChunk(job, {
      didTimeout: false,
      timeRemaining: () => 6
    });
    if (done) {
      finishReadOnlyRender(job);
    } else {
      scheduleReadOnlyChunk(job);
    }
  }

  function ensureEditor() {
    if (window.NavigationEditor) return Promise.resolve();
    if (state.editorPromise) return state.editorPromise;

    const style = document.createElement("link");
    style.rel = "stylesheet";
    style.href = assetURL("edit.css", "/assets/edit.css?v=20261212-2");

    const stylePromise = new Promise((resolve, reject) => {
      style.addEventListener("load", resolve, { once: true });
      style.addEventListener("error", () => reject(new Error("编辑器样式加载失败")), { once: true });
      document.head.append(style);
    });

    const scriptPromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = assetURL("edit.js", "/assets/edit.js?v=20261213-1");
      script.async = true;
      script.addEventListener("load", resolve, { once: true });
      script.addEventListener("error", () => reject(new Error("编辑模式加载失败")), { once: true });
      document.head.append(script);
    });

    state.editorPromise = Promise.all([stylePromise, scriptPromise]).then(
      () => undefined,
      (error) => {
        state.editorPromise = null;
        throw error;
      }
    );
    return state.editorPromise;
  }

  function assetURL(name, fallback) {
    const output = window.NAV_CONFIG?.assets?.[name];
    return output ? "/assets/" + output : fallback;
  }

  function loadSettingsStyles() {
    if (document.querySelector('link[data-settings-modal-style="true"]')) return Promise.resolve();
    const style = document.createElement("link");
    style.rel = "stylesheet";
    style.dataset.settingsModalStyle = "true";
    style.href = assetURL("settings.css", "/assets/settings.css?v=20261212-3");
    return new Promise((resolve, reject) => {
      style.addEventListener("load", resolve, { once: true });
      style.addEventListener("error", () => {
        style.remove();
        reject(new Error("设置样式加载失败"));
      }, { once: true });
      document.head.append(style);
    });
  }

  const SETTINGS_PAGE_ROUTES = Object.freeze({
    security: "/settings",
    cache: "/settings",
    site: "/settings/site",
    devices: "/settings/devices",
    "login-logs": "/settings/login-logs"
  });

  async function loadSettingsPages(tabName) {
    if (state.settingsLoadedViews.has(tabName)) return;
    const route = SETTINGS_PAGE_ROUTES[tabName];
    const view = elements.settingsModal.querySelector('[data-settings-view="' + tabName + '"]');
    if (!route || !view) throw new Error("设置页面不存在，请刷新后重试");

    let pagePromise = state.settingsPagePromises.get(route);
    if (!pagePromise) {
      pagePromise = (async () => {
        const response = await fetch(route, { credentials: "same-origin", cache: "no-cache" });
        if (!response.ok) throw new Error("设置内容加载失败（" + response.status + "）");
        const parsed = new DOMParser().parseFromString(await response.text(), "text/html");
        const main = parsed.querySelector(".settings-main");
        if (!main) throw new Error("设置内容格式无效，请重新登录后重试");
        return { parsed, main };
      })();
      state.settingsPagePromises.set(route, pagePromise);
      pagePromise.catch(() => {
        if (state.settingsPagePromises.get(route) === pagePromise) state.settingsPagePromises.delete(route);
      });
    }

    const { parsed, main } = await pagePromise;
    if (state.settingsLoadedViews.has(tabName)) return;
    if (tabName === "security") {
      const children = Array.from(main.children).filter((child) => !child.matches(".cache-settings"));
      view.replaceChildren(...children.map((child) => document.importNode(child, true)));
    } else if (tabName === "cache") {
      const cacheSettings = main.querySelector(".cache-settings");
      if (!cacheSettings) throw new Error("缓存设置内容缺失，请刷新后重试");
      view.replaceChildren(document.importNode(cacheSettings, true));
    } else {
      view.replaceChildren(...Array.from(main.children, (child) => document.importNode(child, true)));
      if (tabName === "devices") {
        const drawer = parsed.querySelector(".right-drawer");
        if (drawer) view.append(document.importNode(drawer, true));
      }
    }
    state.settingsLoadedViews.add(tabName);
  }

  function loadSettingsScript() {
    return new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = assetURL("settings.js", "/assets/settings.js?v=20261213-3");
      script.async = true;
      script.addEventListener("load", resolve, { once: true });
      script.addEventListener("error", () => {
        script.remove();
        reject(new Error("设置功能加载失败"));
      }, { once: true });
      document.head.append(script);
    });
  }

  function reportSettingsLoadError(error) {
    window.AppToast.show(error?.message || "设置加载失败，请重试。", "error");
  }

  function initializeSettingsTab(tabName) {
    if (!state.settingsLoaded) return Promise.resolve();
    let pending = state.settingsTabPromises.get(tabName);
    if (pending) return pending;
    pending = (async () => {
      await loadSettingsPages(tabName);
      const settings = window.AppSettings;
      if (settings && typeof settings.initTab === "function") await settings.initTab(tabName);
    })();
    state.settingsTabPromises.set(tabName, pending);
    pending.catch(() => {
      if (state.settingsTabPromises.get(tabName) === pending) state.settingsTabPromises.delete(tabName);
    });
    return pending;
  }

  async function ensureSettings() {
    if (state.settingsLoaded) return initializeSettingsTab(state.settingsActiveTab);
    if (state.settingsPromise) return state.settingsPromise;
    state.settingsPromise = (async () => {
      await Promise.all([loadSettingsStyles(), loadSettingsPages(state.settingsActiveTab)]);
      await loadSettingsScript();
      state.settingsLoaded = true;
      elements.settingsModal.setAttribute("aria-busy", "false");
      elements.settingsModalLoading.hidden = true;
      elements.settingsModalContent.setAttribute("aria-busy", "false");
      await selectSettingsTab(state.settingsActiveTab);
    })().catch((error) => {
      state.settingsPromise = null;
      elements.settingsModal.setAttribute("aria-busy", "false");
      elements.settingsModalLoading.hidden = true;
      elements.settingsModalContent.setAttribute("aria-busy", "false");
      reportSettingsLoadError(error);
      throw error;
    });
    return state.settingsPromise;
  }

  function selectSettingsTab(name, focus) {
    state.settingsActiveTab = name;
    for (const tab of elements.settingsModal.querySelectorAll("[data-settings-tab]")) {
      const selected = tab.dataset.settingsTab === name;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
      if (selected && focus) tab.focus();
    }
    for (const view of elements.settingsModal.querySelectorAll("[data-settings-view]")) {
      view.hidden = view.dataset.settingsView !== name;
    }
    return initializeSettingsTab(name);
  }

  function ensureLoginLogsTab() {
    const tabs = elements.settingsModal.querySelector(".settings-modal-tabs");
    if (!tabs || elements.settingsModal.querySelector('[data-settings-tab="login-logs"]')) return;
    const tab = document.createElement("button");
    tab.className = "settings-modal-tab";
    tab.id = "settings-tab-login-logs";
    tab.type = "button";
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-selected", "false");
    tab.setAttribute("aria-controls", "settings-panel-login-logs");
    tab.tabIndex = -1;
    tab.dataset.settingsTab = "login-logs";
    tab.textContent = "登录日志";
    tabs.append(tab);

    const view = document.createElement("section");
    view.className = "settings-modal-view";
    view.id = "settings-panel-login-logs";
    view.setAttribute("role", "tabpanel");
    view.setAttribute("aria-labelledby", tab.id);
    view.dataset.settingsView = "login-logs";
    view.hidden = true;
    elements.settingsModalContent.append(view);
  }

  function openSettings() {
    window.clearTimeout(state.settingsCloseTimer);
    const settingsStyle = document.querySelector('link[data-settings-modal-style="true"]');
    if (settingsStyle) settingsStyle.disabled = false;
    elements.settingsModal.hidden = false;
    elements.settingsModalLoading.hidden = state.settingsLoaded;
    elements.settingsModal.setAttribute("aria-busy", String(!state.settingsLoaded));
    document.body.classList.add("settings-modal-open");
    requestAnimationFrame(() => elements.settingsModal.classList.add("is-open"));
    elements.settingsModalClose.focus();
    ensureSettings().catch(() => {});
  }

  function closeSettings() {
    elements.settingsModal.classList.remove("is-open");
    elements.settingsModal.setAttribute("aria-busy", "false");
    document.body.classList.remove("settings-modal-open");
    elements.settingsTrigger.focus();
    state.settingsCloseTimer = window.setTimeout(() => {
      if (!elements.settingsModal.classList.contains("is-open")) {
        elements.settingsModal.hidden = true;
        const style = document.querySelector('link[data-settings-modal-style="true"]');
        if (style) style.disabled = true;
      }
    }, 200);
  }

  function initSettingsModal() {
    ensureLoginLogsTab();
    elements.settingsTrigger.addEventListener("click", openSettings);
    elements.settingsModalClose.addEventListener("click", closeSettings);
    elements.settingsModalBackdrop.addEventListener("click", closeSettings);
    for (const tab of elements.settingsModal.querySelectorAll("[data-settings-tab]")) {
      tab.addEventListener("click", () => {
        selectSettingsTab(tab.dataset.settingsTab).catch(reportSettingsLoadError);
      });
      tab.addEventListener("keydown", (event) => {
        if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        const tabs = Array.from(elements.settingsModal.querySelectorAll("[data-settings-tab]"));
        const index = tabs.indexOf(tab);
        const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
          : (index + (["ArrowRight", "ArrowDown"].includes(event.key) ? 1 : tabs.length - 1)) % tabs.length;
        selectSettingsTab(tabs[next].dataset.settingsTab, true).catch(reportSettingsLoadError);
      });
    }
    document.addEventListener("keydown", (event) => {
      if (elements.settingsModal.hidden) return;
      if (event.key === "Escape") {
        if (!elements.settingsModal.querySelector(".right-drawer.is-open")) closeSettings();
        return;
      }
      if (event.key !== "Tab") return;
      if (elements.settingsModal.querySelector(".right-drawer.is-open")) return;
      const focusable = Array.from(elements.settingsModal.querySelectorAll(
        'button:not([disabled]):not([tabindex="-1"]), a[href], input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'
      )).filter((node) => !node.hidden && node.getClientRects().length > 0);
      if (!focusable.length) {
        event.preventDefault();
        elements.settingsModalClose.focus();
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
    });
  }

  async function startEditing() {
    if (!state.loaded || state.editing || state.loadingEditor) return;
    state.loadingEditor = true;
    syncEditButton();
    setStatus("");

    setIconButtonLoading(elements.editButton, true);
    try {
      await ensureEditor();
      await window.NavigationEditor.enter();
      setIconButtonLoading(elements.editButton, false);
      state.loadingEditor = false;
      syncChrome();
    } catch (error) {
      setIconButtonLoading(elements.editButton, false);
      state.loadingEditor = false;
      syncChrome();
      setStatus(error.message + "，请刷新页面后重试", "error");
    }
  }

  async function requestJSON(url, options) {
    return window.NavAPI.requestJSON(url, options);
  }

  function toggleEditing() {
    if (state.editing) {
      window.NavigationEditor?.exit?.();
      return;
    }
    startEditing();
  }

  function confirmSession() {
    if (state.sessionVerified) return Promise.resolve();
    if (state.sessionVerification) return state.sessionVerification;
    state.sessionVerification = requestJSON("/api/config").then(() => {
      state.sessionVerified = true;
    }).finally(() => {
      state.sessionVerification = null;
    });
    return state.sessionVerification;
  }

  async function load(force = false, notify = false) {
    if (state.editing) return;
    const firstLoad = !state.loaded;
    elements.categories.setAttribute("aria-busy", "true");
    if (firstLoad) elements.categories.replaceChildren(createNavigationSkeleton());
    elements.refresh.disabled = true;
    elements.refresh.classList.add("is-loading");
    elements.refresh.setAttribute("aria-busy", "true");
    try {
      // Never reveal an IndexedDB snapshot until the current API session has been
      // confirmed. /api/config is a small authenticated endpoint; API base scope
      // keeps snapshots isolated between configured backends.
      await confirmSession();
      const data = await window.NavData.load({ force });
      adoptNavigation(data);
      setStatus("");
      if (notify) window.AppToast.show("导航已刷新", "success");
    } catch (error) {
      if (error.status === 401 || error.code === "INVALIDATED" || error.name === "AbortError") return;
      if (state.loaded) {
        syncDataStatus();
        if (notify) window.AppToast.show("刷新失败，当前显示的是已保存的导航", "error");
        return;
      }
      elements.categories.replaceChildren();
      const message = error instanceof TypeError
        ? "导航数据请求失败，浏览器无法读取后端响应，请检查网络或跨域配置。"
        : error.message || "导航加载失败，请刷新页面后重试";
      setStatus(message, "error");
    } finally {
      elements.categories.removeAttribute("aria-busy");
      elements.refresh.classList.remove("is-loading");
      elements.refresh.removeAttribute("aria-busy");
      syncChrome();
      syncDataStatus();
    }
  }

  elements.searchEngine.addEventListener("change", () => {
    const value = SEARCH_ENGINES[elements.searchEngine.value] ? elements.searchEngine.value : "bing";
    elements.searchEngine.value = value;
    try {
      window.localStorage.setItem(SEARCH_ENGINE_STORAGE_KEY, value);
    } catch {
      // Search still works when browser storage is unavailable.
    }
    syncSearchAction();
  });
  elements.searchForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const query = elements.search.value.trim();
    if (!query) {
      elements.search.focus();
      return;
    }
    const endpoint = selectedSearchEngine().endpoint;
    window.location.assign(endpoint + encodeURIComponent(query));
  });
  elements.categoryMenu.addEventListener("click", () => {
    setSidebarOpen(elements.categorySidebar.hidden, true);
  });
  elements.categorySidebarBackdrop.addEventListener("click", () => {
    setSidebarOpen(false, true);
  });
  elements.backToTop.addEventListener("click", () => {
    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    window.scrollTo({
      top: 0,
      behavior: reduceMotion ? "auto" : "smooth"
    });
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !elements.categorySidebar.hidden) {
      setSidebarOpen(false, true);
    }
  });
  window.addEventListener("scroll", updateBackToTop, { passive: true });
  elements.editButton.addEventListener("click", toggleEditing);
  elements.logout.addEventListener("click", async () => {
    if (isDirty() && !window.confirm("还有未保存的导航更改，确定退出吗？")) return;
    setIconButtonLoading(elements.logout, true);
    try {
      await window.NavData.logout();
      window.location.replace("/login");
    } catch (error) {
      if (error.status === 401 || error.message === "unauthorized") {
        window.location.replace("/login");
        return;
      }
      setIconButtonLoading(elements.logout, false);
      const message = error instanceof TypeError
        ? "退出失败，请检查网络连接后重试。"
        : error.status === 403
          ? "退出请求被拒绝，请检查后端 SITE_ORIGINS 是否包含当前页面的完整地址（含端口）。"
        : error.message || "退出失败，请稍后重试。";
      window.AppToast.show(message, "error");
    }
  });

  window.NavigationApp = {
    cloneNavigation,
    navigationKey,
    isDirty,
    safeURL,
    hostOf,
    setStatus,
    requestJSON,
    renderReadOnly,
    updateBeforeUnload,
    syncChrome,
    getSaved() {
      return state.saved;
    },
    getDraft() {
      return state.draft;
    },
    getEditETag() {
      return state.editETag;
    },
    replaceDraft(value) {
      state.draft = cloneNavigation(value);
    },
    enterEditing() {
      cancelReadOnlyRender();
      state.draft = cloneNavigation(state.saved);
      state.editETag = state.viewETag;
      state.editing = true;
      syncChrome(false);
    },
    exitEditing(savedValue, options) {
      if (savedValue) {
        state.saved = cloneNavigation(savedValue);
        state.draft = cloneNavigation(savedValue);
        state.viewETag = window.NavData.getSnapshot()?.etag || null;
      } else {
        state.draft = cloneNavigation(state.saved);
      }
      state.editing = false;
      if (!savedValue) {
        const snapshot = window.NavData.getSnapshot();
        if (snapshot) {
          state.saved = cloneNavigation(snapshot.data);
          state.draft = cloneNavigation(snapshot.data);
          state.viewETag = snapshot.etag;
        }
      }
      syncChrome(false);
      renderReadOnly(options);
    }
  };

  window.NavData.subscribe((event) => {
    if (event.type === "updated" && event.data) {
      if (!state.sessionVerified) return;
      if (!state.editing) adoptNavigation(event.data);
      else if (event.reason !== "save" && window.NavData.getStatus().etag !== state.editETag) {
        window.AppToast.show("服务器导航已更新，当前编辑内容未被替换；保存时将检查冲突。", "error");
        return;
      }
    } else if (event.type === "cleared") {
      clearView();
      if (!["settings", "logout", "logout-all", "unauthorized", "self-revoke"].includes(event.reason)) {
        window.AppToast.show("本机导航数据已清除，点击刷新可重新加载。", "info");
      }
    }
    syncDataStatus();
  });

  elements.refresh.addEventListener("click", () => load(true, true));
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && !state.cleared && !state.editing) load();
  });
  window.addEventListener("online", () => {
    if (!state.cleared && !state.editing) load();
  });
  function applySiteMetadata(site) {
    const title = typeof site?.siteTitle === "string" ? site.siteTitle.trim() : "";
    if (title) {
      document.title = title;
      const heading = document.querySelector(".heading-copy h1");
      heading.textContent = title;
      heading.removeAttribute("aria-busy");
    }
    if (typeof site?.passwordEnabled === "boolean") elements.logout.hidden = !site.passwordEnabled;
  }

  window.NavAPI.subscribeSite?.(applySiteMetadata);
  window.NavAPI.site().then(applySiteMetadata).catch(() => {});

  restoreSearchEngine();
  initSettingsModal();
  syncChrome();
  updateBackToTop();
  load(false);
})();

(() => {
  "use strict";

  const elements = {
    categories: document.getElementById("categories"),
    status: document.getElementById("status"),
    logout: document.getElementById("logout-button"),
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
    editing: false,
    loadingEditor: false,
    editorPromise: null,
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
    const text = message || "";
    const isResult = kind === "success" || kind === "error";
    const canToast = window.AppToast && typeof window.AppToast.show === "function";

    if (isResult && text && canToast) {
      window.AppToast.show(text, kind);
      elements.status.textContent = "";
      elements.status.className = "status";
      return;
    }

    elements.status.textContent = text;
    elements.status.className = kind ? "status " + kind : "status";
  }

  function updateBeforeUnload() {
    window.onbeforeunload = isDirty() ? () => true : null;
  }

  function syncEditButton() {
    const label = state.editing ? "退出编辑" : "编辑导航";
    if (state.loadingEditor) {
      elements.editButton.disabled = true;
      return;
    }
    elements.editButton.textContent = label;
    elements.editButton.disabled = !state.loaded;
    elements.editButton.title = label;
    elements.editButton.setAttribute("aria-label", label);
    elements.editButton.setAttribute("aria-pressed", state.editing ? "true" : "false");
  }

  function syncChrome() {
    syncSearchAction();
    syncEditButton();
    document.body.classList.toggle("is-editing", state.editing);
    updateBeforeUnload();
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
    elements.categories.replaceChildren(job.stage);
    if (typeof job.onComplete === "function") job.onComplete();
  }

  function renderReadOnly(options) {
    const onComplete = options && typeof options.onComplete === "function"
      ? options.onComplete
      : null;
    cancelReadOnlyRender();
    buildCategoryNavigation();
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
    style.href = "/assets/edit.css?v=20261212-2";

    const stylePromise = new Promise((resolve, reject) => {
      style.addEventListener("load", resolve, { once: true });
      style.addEventListener("error", () => reject(new Error("编辑器样式加载失败")), { once: true });
      document.head.append(style);
    });

    const scriptPromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "/assets/edit.js?v=20261212-1";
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

  async function startEditing() {
    if (!state.loaded || state.editing || state.loadingEditor) return;
    state.loadingEditor = true;
    syncEditButton();
    setStatus("");

    const stopBusy = window.AppToast.busy(elements.editButton, "加载中");
    try {
      await ensureEditor();
      stopBusy();
      state.loadingEditor = false;
      syncChrome();
      window.NavigationEditor.enter();
    } catch (error) {
      stopBusy();
      state.loadingEditor = false;
      syncChrome();
      setStatus(error.message + "，请刷新页面后重试", "error");
    }
  }

  async function requestJSON(url, options) {
    const response = await fetch(url, Object.assign({
      credentials: "same-origin",
      cache: "no-store"
    }, options || {}));
    if (response.status === 401) {
      window.location.replace("/login");
      throw new Error("unauthorized");
    }
    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (!response.ok) {
      throw new Error(data && data.error ? data.error : "请求失败");
    }
    return data;
  }

  function toggleEditing() {
    if (state.editing) {
      window.NavigationEditor?.exit?.();
      return;
    }
    startEditing();
  }

  async function load() {
    elements.categories.setAttribute("aria-busy", "true");
    elements.categories.replaceChildren(createNavigationSkeleton());
    try {
      const data = await requestJSON("/api/data", {
        headers: { Accept: "application/json" }
      });
      state.saved = cloneNavigation(data);
      state.draft = cloneNavigation(data);
      state.loaded = true;
      renderReadOnly();
      setStatus("");
    } catch (error) {
      if (error.message === "unauthorized") return;
      elements.categories.replaceChildren(element("div", "empty", "暂时无法读取导航数据"));
      setStatus("加载失败，请刷新页面后重试", "error");
    } finally {
      elements.categories.removeAttribute("aria-busy");
      syncChrome();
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
    const stopBusy = window.AppToast.busy(elements.logout, "退出中");
    try {
      await requestJSON("/api/logout", { method: "POST" });
      window.location.replace("/login");
    } catch (error) {
      if (error.message !== "unauthorized") {
        setStatus("退出失败，请稍后重试", "error");
      }
      stopBusy();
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
    replaceDraft(value) {
      state.draft = cloneNavigation(value);
    },
    enterEditing() {
      cancelReadOnlyRender();
      state.draft = cloneNavigation(state.saved);
      state.editing = true;
      syncChrome();
    },
    exitEditing(savedValue, options) {
      if (savedValue) {
        state.saved = cloneNavigation(savedValue);
        state.draft = cloneNavigation(savedValue);
      } else {
        state.draft = cloneNavigation(state.saved);
      }
      state.editing = false;
      syncChrome();
      renderReadOnly(options);
    }
  };

  restoreSearchEngine();
  syncChrome();
  updateBackToTop();
  load();
})();

(() => {
  "use strict";

  const app = window.NavigationApp;
  if (!app) return;

  const DROP_HYSTERESIS = 14;

  const elements = {
    categories: document.getElementById("categories")
  };

  const ICON_PATHS = Object.freeze({
    link: [
      "M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71",
      "M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"
    ],
    plus: [
      "M5 12h14",
      "M12 5v14"
    ],
    grip: [
      "M9 5h.01",
      "M15 5h.01",
      "M9 12h.01",
      "M15 12h.01",
      "M9 19h.01",
      "M15 19h.01"
    ],
    trash: [
      "M3 6h18",
      "M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6",
      "M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2",
      "M10 11v6",
      "M14 11v6"
    ],
    close: [
      "M18 6 6 18",
      "m6 6 12 12"
    ]
  });

  const flipAnimations = new WeakMap();

  let draft = null;
  let busy = false;
  let baselineCategories = [];
  let baselineCategoryBookmarks = new Map();
  let baselineFields = new WeakMap();
  let dirtyFields = new WeakMap();
  let dirtyFieldCount = 0;
  let structureDirty = false;
  let buildGeneration = 0;
  let drag = null;
  let editorToolbar = null;
  let toolbarStatus = null;
  let cancelButton = null;
  let saveButton = null;
  let addCategoryButton = null;
  let editorEmpty = null;
  let linkDialog = null;
  let linkDialogForm = null;
  let linkDialogInput = null;
  let linkDialogName = null;
  let linkDialogBookmark = null;
  let linkDialogTrigger = null;
  let linkDialogOriginalURL = "";
  let linkDialogPointerStartedOutside = false;

  let categoryNodes;
  let bookmarkNodes;
  let nodeCategories;
  let nodeBookmarks;
  let categoryContexts;

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function dirty() {
    return structureDirty || dirtyFieldCount > 0;
  }

  function resetDirtyTracking() {
    baselineCategories = [];
    baselineCategoryBookmarks = new Map();
    baselineFields = new WeakMap();
    dirtyFields = new WeakMap();
    dirtyFieldCount = 0;
    structureDirty = false;
  }

  function captureDirtyBaseline() {
    resetDirtyTracking();
    baselineCategories = draft.categories.slice();
    for (const category of baselineCategories) {
      baselineCategoryBookmarks.set(category, category.bookmarks.slice());
      baselineFields.set(category, { name: category.name });
      for (const bookmark of category.bookmarks) {
        baselineFields.set(bookmark, { name: bookmark.name, url: bookmark.url, description: bookmark.description || "" });
      }
    }
  }

  function updateFieldDirty(record, field, value) {
    const baseline = baselineFields.get(record);
    if (!baseline || !Object.prototype.hasOwnProperty.call(baseline, field)) return;
    let fields = dirtyFields.get(record);
    if (!fields) { fields = new Set(); dirtyFields.set(record, fields); }
    const changed = !Object.is(value, baseline[field]);
    const wasChanged = fields.has(field);
    if (changed && !wasChanged) { fields.add(field); dirtyFieldCount += 1; }
    else if (!changed && wasChanged) { fields.delete(field); dirtyFieldCount -= 1; }
  }

  function refreshStructureDirty() {
    if (draft.categories.length !== baselineCategories.length) { structureDirty = true; return; }
    for (let index = 0; index < baselineCategories.length; index += 1) {
      const category = draft.categories[index];
      if (category !== baselineCategories[index]) { structureDirty = true; return; }
      const baselineBookmarks = baselineCategoryBookmarks.get(category);
      if (!baselineBookmarks || category.bookmarks.length !== baselineBookmarks.length) { structureDirty = true; return; }
      for (let bookmarkIndex = 0; bookmarkIndex < baselineBookmarks.length; bookmarkIndex += 1) {
        if (category.bookmarks[bookmarkIndex] !== baselineBookmarks[bookmarkIndex]) { structureDirty = true; return; }
      }
    }
    structureDirty = false;
  }

  function resetNodeMaps() {
    categoryNodes = new WeakMap();
    bookmarkNodes = new WeakMap();
    nodeCategories = new WeakMap();
    nodeBookmarks = new WeakMap();
    categoryContexts = new WeakMap();
  }

  function iconSvg(name) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    svg.classList.add("editor-icon");
    for (const pathData of ICON_PATHS[name] || []) {
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("d", pathData);
      svg.append(path);
    }
    return svg;
  }

  function iconButton(icon, label, className, handler) {
    const button = element("button", "icon-button " + className);
    button.type = "button";
    button.title = label;
    button.setAttribute("aria-label", label);
    button.append(iconSvg(icon));
    button.addEventListener("click", handler);
    return button;
  }

  function labeledIconButton(icon, label, className, handler) {
    const button = actionButton("", className, handler);
    button.title = label;
    button.setAttribute("aria-label", label);
    button.append(iconSvg(icon), element("span", "button-label", label));
    return button;
  }

  function installControls() {
    if (editorToolbar) return;
    editorToolbar = element("div", "editor-toolbar");
    editorToolbar.setAttribute("role", "region");
    editorToolbar.setAttribute("aria-label", "编辑导航");
    toolbarStatus = element("span", "editor-toolbar-status", "编辑模式 · 实时预览");
    const actions = element("div", "editor-toolbar-actions");
    addCategoryButton = labeledIconButton("plus", "添加分类", "button-secondary", addCategory);
    cancelButton = actionButton("取消", "button-ghost", cancelEditing);
    saveButton = actionButton("保存", "button-primary", saveEditing);
    actions.append(addCategoryButton, cancelButton, saveButton);
    editorToolbar.append(toolbarStatus, actions);
    document.body.append(editorToolbar);
  }

  function removeControls() {
    if (linkDialog) {
      if (linkDialog.open) linkDialog.close();
      linkDialog.remove();
      linkDialog = null;
      linkDialogForm = null;
      linkDialogInput = null;
      linkDialogName = null;
      linkDialogBookmark = null;
      linkDialogTrigger = null;
      linkDialogOriginalURL = "";
      linkDialogPointerStartedOutside = false;
    }
    if (!editorToolbar) return;
    editorToolbar.remove();
    editorToolbar = null;
    toolbarStatus = null;
    cancelButton = null;
    saveButton = null;
    addCategoryButton = null;
  }

  function updateChrome() {
    if (!draft || !saveButton) return;
    const changed = dirty();
    toolbarStatus.textContent = changed
      ? "实时预览 · 尚未保存"
      : "编辑模式 · 实时预览";
    editorToolbar.classList.toggle("has-unsaved-changes", changed);
    saveButton.disabled = busy || !changed;
    cancelButton.disabled = busy;
    app.updateBeforeUnload(changed);
  }

  function inlineInput(value, options) {
    const input = document.createElement("input");
    input.type = options.type || "text";
    input.value = value || "";
    input.maxLength = options.maxLength || 2048;
    input.placeholder = options.placeholder || "";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.setAttribute("aria-label", options.label);
    input.addEventListener("input", options.onInput);
    return input;
  }

  function inlineTextarea(value, options) {
    const input = document.createElement("textarea");
    input.rows = options.rows || 2;
    input.value = value || "";
    input.maxLength = options.maxLength || 2048;
    input.placeholder = options.placeholder || "";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.setAttribute("aria-label", options.label);
    input.addEventListener("input", options.onInput);
    return input;
  }

  function actionButton(label, className, handler) {
    const button = element("button", "button " + className, label);
    button.type = "button";
    button.addEventListener("click", handler);
    return button;
  }

  function dragHandle(label) {
    const handle = element("button", "drag-handle");
    handle.type = "button";
    handle.title = label;
    handle.setAttribute("aria-label", label);
    handle.append(iconSvg("grip"));
    return handle;
  }

  function focusInput(input) {
    requestAnimationFrame(() => {
      input.focus({ preventScroll: true });
      input.select();
    });
  }

  function isOutsideLinkDialog(event) {
    const rect = linkDialog.getBoundingClientRect();
    return event.clientX < rect.left || event.clientX > rect.right ||
      event.clientY < rect.top || event.clientY > rect.bottom;
  }

  function installLinkDialog() {
    if (linkDialog) return;

    linkDialog = element("dialog", "link-dialog");
    linkDialog.id = "bookmark-link-dialog";
    linkDialog.setAttribute("aria-labelledby", "link-dialog-title");
    linkDialogForm = element("form", "link-dialog-form");
    linkDialogForm.noValidate = true;

    const header = element("div", "link-dialog-header");
    const heading = element("div", "link-dialog-heading");
    const title = element("h2", "link-dialog-title", "编辑链接");
    title.id = "link-dialog-title";
    linkDialogName = element("p", "link-dialog-name");
    heading.append(title, linkDialogName);

    const closeButton = iconButton("close", "关闭", "link-dialog-close", () => {
      closeLinkDialog(false);
    });
    header.append(heading, closeButton);

    const field = element("label", "link-dialog-field");
    const fieldLabel = element("span", "link-dialog-label", "链接地址");
    linkDialogInput = document.createElement("input");
    linkDialogInput.type = "url";
    linkDialogInput.className = "link-dialog-input";
    linkDialogInput.maxLength = 2048;
    linkDialogInput.placeholder = "https://example.com";
    linkDialogInput.autocomplete = "url";
    linkDialogInput.spellcheck = false;
    linkDialogInput.setAttribute("aria-label", "链接地址");
    field.append(fieldLabel, linkDialogInput);

    const hint = element("p", "link-dialog-hint", "请输入以 http:// 或 https:// 开头的完整地址。");
    const footer = element("div", "link-dialog-actions");
    const cancelButton = actionButton("取消", "button-ghost", () => {
      closeLinkDialog(false);
    });
    const doneButton = actionButton("完成", "button-primary", () => {
      closeLinkDialog(true);
    });
    footer.append(cancelButton, doneButton);

    linkDialogForm.append(header, field, hint, footer);
    linkDialog.append(linkDialogForm);
    document.body.append(linkDialog);

    linkDialogInput.addEventListener("input", () => {
      if (!linkDialogBookmark) return;
      linkDialogBookmark.url = linkDialogInput.value;
      updateFieldDirty(linkDialogBookmark, "url", linkDialogInput.value);
      updateChrome();
    });
    linkDialogForm.addEventListener("submit", (event) => {
      event.preventDefault();
      closeLinkDialog(true);
    });
    linkDialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      closeLinkDialog(false);
    });
    // Only a gesture that starts on the backdrop can close the dialog.
    linkDialog.addEventListener("pointerdown", (event) => {
      linkDialogPointerStartedOutside = event.target === linkDialog && isOutsideLinkDialog(event);
    });
    linkDialog.addEventListener("pointercancel", () => {
      linkDialogPointerStartedOutside = false;
    });
    linkDialog.addEventListener("click", (event) => {
      const startedOutside = linkDialogPointerStartedOutside;
      linkDialogPointerStartedOutside = false;
      if (!startedOutside || event.target !== linkDialog || !isOutsideLinkDialog(event)) return;
      closeLinkDialog(false);
    });
    linkDialog.addEventListener("close", () => {
      const trigger = linkDialogTrigger;
      linkDialogBookmark = null;
      linkDialogTrigger = null;
      linkDialogPointerStartedOutside = false;
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    });
  }

  function openLinkDialog(bookmark, trigger) {
    installLinkDialog();
    if (linkDialog.open) closeLinkDialog(true);

    linkDialogBookmark = bookmark;
    linkDialogTrigger = trigger;
    linkDialogOriginalURL = bookmark.url;
    linkDialogName.textContent = bookmark.name || "未命名站点";
    linkDialogInput.value = bookmark.url;
    linkDialogPointerStartedOutside = false;
    linkDialog.showModal();
    focusInput(linkDialogInput);
  }

  function closeLinkDialog(commit) {
    if (!linkDialog?.open) return;
    if (!commit && linkDialogBookmark) {
      linkDialogBookmark.url = linkDialogOriginalURL;
      updateFieldDirty(linkDialogBookmark, "url", linkDialogOriginalURL);
      updateChrome();
    }
    linkDialog.close();
  }

  function updateEditorEmptyState() {
    if (draft.categories.length > 0) {
      editorEmpty?.remove();
      editorEmpty = null;
      return;
    }
    if (!editorEmpty) {
      editorEmpty = element("div", "empty", "还没有分类");
    }
    if (editorEmpty.parentNode !== elements.categories) {
      elements.categories.append(editorEmpty);
    }
  }

  function updateCategoryControls(category) {
    const context = categoryContexts.get(category);
    if (!context) return;
    context.addBookmark.disabled = busy || category.bookmarks.length >= 200;
    context.empty.hidden = category.bookmarks.length > 0;
  }

  function updateStructureControls() {
    for (const category of draft.categories) updateCategoryControls(category);
    if (addCategoryButton) {
      addCategoryButton.disabled = busy || draft.categories.length >= 100;
    }
    updateEditorEmptyState();
  }

  function createBookmarkNode(category, bookmark) {
    const card = element("div", "bookmark bookmark-edit");
    const copy = element("span", "bookmark-text");
    const bookmarkName = inlineInput(bookmark.name, {
      maxLength: 100,
      label: "书签名称",
      placeholder: "站点名称",
      onInput: (event) => {
        bookmark.name = event.target.value;
        updateFieldDirty(bookmark, "name", event.target.value);
        updateChrome();
      }
    });
    const bookmarkURL = inlineInput(bookmark.url, {
      type: "url",
      maxLength: 2048,
      label: "书签链接",
      placeholder: "https://example.com",
      onInput: (event) => {
        bookmark.url = event.target.value;
        updateFieldDirty(bookmark, "url", event.target.value);
        updateChrome();
      }
    });
    const bookmarkDescription = inlineTextarea(bookmark.description, {
      maxLength: 240,
      rows: 2,
      label: "书签介绍",
      placeholder: "暂无介绍",
      onInput: (event) => {
        bookmark.description = event.target.value;
        updateFieldDirty(bookmark, "description", event.target.value);
        updateChrome();
      }
    });
    bookmarkName.className = "bookmark-name-input";
    bookmarkDescription.className = "bookmark-description-input";
    bookmarkURL.className = "bookmark-url-input";
    copy.append(bookmarkName, bookmarkDescription);

    const actions = element("div", "bookmark-edit-actions");
    const linkButton = iconButton("link", "编辑链接", "bookmark-link", () => {
      openLinkDialog(bookmark, linkButton);
    });
    linkButton.setAttribute("aria-haspopup", "dialog");
    linkButton.setAttribute("aria-controls", "bookmark-link-dialog");
    linkButton.addEventListener("pointerdown", (event) => {
      event.stopPropagation();
    });
    linkButton.addEventListener("click", (event) => {
      event.stopPropagation();
    });
    const deleteButton = iconButton("trash", "删除书签", "bookmark-delete", () => {
      const bookmarkIndex = category.bookmarks.indexOf(bookmark);
      if (bookmarkIndex < 0) return;
      category.bookmarks.splice(bookmarkIndex, 1);
      card.remove();
      bookmarkNodes.delete(bookmark);
      nodeBookmarks.delete(card);
      updateCategoryControls(category);
      refreshStructureDirty();
      updateChrome();
    });
    actions.append(linkButton, deleteButton);
    card.append(dragHandle("拖动书签排序"), copy, actions);
    installDirectDrag(card, "bookmark", category, bookmark);
    bookmarkNodes.set(bookmark, card);
    nodeBookmarks.set(card, bookmark);
    return card;
  }

  function createCategoryNode(category, deferBookmarks) {
    const section = element("section", "category");
    const head = element("div", "category-head category-head-edit");
    const categoryName = inlineInput(category.name, {
      maxLength: 100,
      label: "分类名称",
      placeholder: "分类名称",
      onInput: (event) => {
        category.name = event.target.value;
        updateFieldDirty(category, "name", event.target.value);
        updateChrome();
      }
    });
    categoryName.className = "category-name-input";

    const list = element("div", "bookmarks");
    const headActions = element("div", "category-head-actions");
    const addBookmark = iconButton("plus", "添加书签", "category-add-bookmark", () => {
      if (category.bookmarks.length >= 200) {
        window.AppToast.show("每个分类最多可添加 200 个书签", "error");
        return;
      }
      const bookmark = { name: "新站点", url: "https://", description: "", icon: "" };
      category.bookmarks.push(bookmark);
      const card = createBookmarkNode(category, bookmark);
      list.insertBefore(card, context.empty);
      updateCategoryControls(category);
      refreshStructureDirty();
      updateChrome();
      focusInput(card.querySelector(".bookmark-name-input"));
    });
    const deleteCategory = iconButton("trash", "删除分类", "category-delete", () => {
      const categoryIndex = draft.categories.indexOf(category);
      if (categoryIndex < 0) return;
      const bookmarks = category.bookmarks.length;
      const detail = bookmarks ? "该分类下的 " + bookmarks + " 个书签也会一并删除。" : "";
      if (!window.confirm("确定删除“" + (category.name || "未命名分类") + "”吗？" + detail)) return;
      draft.categories.splice(categoryIndex, 1);
      for (const bookmark of category.bookmarks) {
        const bookmarkNode = bookmarkNodes.get(bookmark);
        if (bookmarkNode) nodeBookmarks.delete(bookmarkNode);
        bookmarkNodes.delete(bookmark);
      }
      categoryNodes.delete(category);
      nodeCategories.delete(section);
      categoryContexts.delete(category);
      section.remove();
      updateStructureControls();
      refreshStructureDirty();
      updateChrome();
    });
    headActions.append(addBookmark, deleteCategory);
    head.append(dragHandle("拖动分类排序"), categoryName, headActions);
    installDirectDrag(head, "category", category, null);
    section.append(head);

    if (!deferBookmarks) {
      for (const bookmark of category.bookmarks) list.append(createBookmarkNode(category, bookmark));
    }
    const empty = element("div", "empty compact edit-empty", "此分类还没有书签");
    empty.hidden = category.bookmarks.length > 0;
    list.append(empty);
    section.append(list);

    categoryNodes.set(category, section);
    nodeCategories.set(section, category);
    const context = { section, list, empty, addBookmark };
    categoryContexts.set(category, context);
    return section;
  }

  function addCategory() {
    if (draft.categories.length >= 100) {
      window.AppToast.show("分类数量不能超过 100 个", "error");
      return;
    }
    const category = { name: "新分类 " + (draft.categories.length + 1), bookmarks: [] };
    draft.categories.push(category);
    const section = createCategoryNode(category);
    elements.categories.append(section);
    updateStructureControls();
    refreshStructureDirty();
    updateChrome();
    focusInput(section.querySelector(".category-name-input"));
  }

  async function buildEditor() {
    const generation = ++buildGeneration;
    const categoriesFragment = document.createDocumentFragment();
    for (const category of draft.categories) categoriesFragment.append(createCategoryNode(category, true));
    elements.categories.replaceChildren(categoriesFragment);

    for (const category of draft.categories) {
      const context = categoryContexts.get(category);
      let fragment = document.createDocumentFragment();
      let rendered = 0;
      for (const bookmark of category.bookmarks) {
        fragment.append(createBookmarkNode(category, bookmark));
        rendered += 1;
        if (rendered >= 64) {
          context.list.insertBefore(fragment, context.empty);
          fragment = document.createDocumentFragment();
          rendered = 0;
          await new Promise((resolve) => setTimeout(resolve, 0));
          if (generation !== buildGeneration) return;
        }
      }
      if (rendered) context.list.insertBefore(fragment, context.empty);
    }
    if (generation !== buildGeneration) return;
    updateStructureControls();
    updateChrome();
  }

  function clearAnimations() {
    for (const node of elements.categories.querySelectorAll(".category, .bookmark-edit")) {
      const animation = flipAnimations.get(node);
      if (animation) {
        animation.cancel();
        flipAnimations.delete(node);
      }
    }
  }

  function categoryReflowNodes() {
    return Array.from(elements.categories.querySelectorAll(":scope > .category"))
      .filter((node) => !node.classList.contains("drag-placeholder") &&
        !node.classList.contains("is-dragging"));
  }

  function bookmarkReflowNodes(parent) {
    if (!parent) return [];
    return Array.from(parent.querySelectorAll(".bookmark-edit"))
      .filter((node) => !node.classList.contains("drag-placeholder") &&
        !node.classList.contains("is-dragging"));
  }

  function dragReflowNodes(kind, previousParent, nextParent) {
    if (kind === "category") {
      return categoryReflowNodes();
    }

    const nodes = new Set([
      ...bookmarkReflowNodes(previousParent),
      ...bookmarkReflowNodes(nextParent)
    ]);

    // Moving between lists changes two category heights, so animate every
    // top-level category as well and keep the content below in step.
    if (previousParent !== nextParent) {
      for (const node of categoryReflowNodes()) nodes.add(node);
    }
    return Array.from(nodes);
  }

  function captureReflow(nodes) {
    const positions = new Map();
    for (const node of nodes) {
      const rect = node.getBoundingClientRect();
      positions.set(node, { left: rect.left, top: rect.top });
    }
    return positions;
  }

  function animateReflow(before, nodes) {
    for (const node of nodes) {
      if (!node.animate) continue;
      const oldRect = before.get(node);
      if (!oldRect) continue;
      const nextRect = node.getBoundingClientRect();
      const x = oldRect.left - nextRect.left;
      const y = oldRect.top - nextRect.top;
      if (Math.abs(x) < 1 && Math.abs(y) < 1) continue;

      flipAnimations.get(node)?.cancel();
      const animation = node.animate([
        { transform: "translate(" + x + "px, " + y + "px)" },
        { transform: "translate(0, 0)" }
      ], {
        duration: 120,
        easing: "cubic-bezier(0.2, 0.8, 0.2, 1)"
      });
      flipAnimations.set(node, animation);
      animation.finished.then(() => {
        if (flipAnimations.get(node) === animation) flipAnimations.delete(node);
      }).catch(() => {});
    }
  }

  function movePlaceholderTo(parent, before) {
    if (!drag || !parent) return false;
    const currentNext = drag.placeholder.nextSibling;
    if (drag.placeholder.parentNode === parent && currentNext === before) return false;
    parent.insertBefore(drag.placeholder, before);
    return true;
  }

  function dragProbe(pointerX, pointerY) {
    // The pointer itself decides placement. Using the dragged element's
    // center instead makes tall items feel dead: the center sits far from
    // the finger, so dragging up needs a huge motion while dragging down
    // triggers almost immediately.
    return { x: pointerX, y: pointerY };
  }

  function insertionIndex(parent, candidates) {
    if (!drag || drag.placeholder.parentNode !== parent) return -1;
    let index = 0;
    for (const node of candidates) {
      const relation = node.compareDocumentPosition(drag.placeholder);
      if (relation & Node.DOCUMENT_POSITION_FOLLOWING) index += 1;
    }
    return index;
  }

  // Rect for hit-testing that ignores in-flight FLIP transforms, so drop
  // decisions always use the settled layout instead of mid-animation rects.
  function settledRect(node) {
    const rect = node.getBoundingClientRect();
    const transform = getComputedStyle(node).transform;
    if (!transform || transform === "none") return rect;
    const match = transform.match(/matrix\(([^)]+)\)/);
    if (!match) return rect;
    const parts = match[1].split(",").map(Number);
    const dx = parts[4] || 0;
    const dy = parts[5] || 0;
    return {
      left: rect.left - dx,
      top: rect.top - dy,
      right: rect.right - dx,
      bottom: rect.bottom - dy,
      width: rect.width,
      height: rect.height
    };
  }

  function categoryDropPosition(probe) {
    const candidates = categoryReflowNodes();
    const currentIndex = insertionIndex(elements.categories, candidates);
    const slot = settledRect(drag.placeholder);

    // Adjacent moves react at the gap next to the placeholder, not at the
    // neighbor's middle, which is half a category away for tall sections.
    if (currentIndex > 0) {
      const prev = settledRect(candidates[currentIndex - 1]);
      if (probe.y < (prev.bottom + slot.top) / 2 - DROP_HYSTERESIS) {
        return { parent: elements.categories, before: candidates[currentIndex - 1] };
      }
    }
    if (currentIndex < candidates.length) {
      const next = settledRect(candidates[currentIndex]);
      if (probe.y > (slot.bottom + next.top) / 2 + DROP_HYSTERESIS) {
        return {
          parent: elements.categories,
          before: candidates[currentIndex + 1] || null
        };
      }
    }

    // Far jumps: pointer clearly inside another category (past its middle).
    let rawIndex = candidates.length;
    for (let index = 0; index < candidates.length; index += 1) {
      const rect = settledRect(candidates[index]);
      if (probe.y < rect.top + rect.height / 2) {
        rawIndex = index;
        break;
      }
    }
    if (Math.abs(rawIndex - currentIndex) <= 1) rawIndex = currentIndex;
    return {
      parent: elements.categories,
      before: rawIndex >= candidates.length ? null : candidates[rawIndex]
    };
  }

  function rectDistance(point, rect) {
    const dx = point.x < rect.left ? rect.left - point.x :
      point.x > rect.right ? point.x - rect.right : 0;
    const dy = point.y < rect.top ? rect.top - point.y :
      point.y > rect.bottom ? point.y - rect.bottom : 0;
    return Math.hypot(dx, dy);
  }

  function categoryAtProbe(probe) {
    const candidates = categoryReflowNodes();
    if (candidates.length === 0) return null;
    const currentCategory = drag.placeholder.parentNode?.closest(".category");

    if (currentCategory && nodeCategories.has(currentCategory)) {
      const currentDistance = rectDistance(probe, settledRect(currentCategory));
      if (currentDistance <= DROP_HYSTERESIS) return currentCategory;
    }

    let nearest = null;
    let nearestDistance = Infinity;
    for (const node of candidates) {
      const distance = rectDistance(probe, settledRect(node));
      if (distance < nearestDistance) {
        nearest = node;
        nearestDistance = distance;
      }
    }
    if (!nearest) return null;

    // Entering another category requires the pointer to be inside it with a
    // hysteresis margin, otherwise hover on the border flaps the placeholder.
    if (nearest !== currentCategory) {
      const rect = settledRect(nearest);
      const insetX = Math.min(DROP_HYSTERESIS, rect.width / 4);
      const insetY = Math.min(DROP_HYSTERESIS, rect.height / 4);
      if (probe.x < rect.left + insetX || probe.x > rect.right - insetX ||
          probe.y < rect.top + insetY || probe.y > rect.bottom - insetY) {
        return currentCategory && nodeCategories.has(currentCategory)
          ? currentCategory
          : nearest;
      }
    }
    return nearest;
  }

  function bookmarkDropPosition(probe) {
    const categoryNode = categoryAtProbe(probe);
    const category = nodeCategories.get(categoryNode);
    const context = categoryContexts.get(category);
    if (!category || !context) return null;

    const candidates = bookmarkReflowNodes(context.list);
    const currentIndex = insertionIndex(context.list, candidates);
    if (candidates.length === 0) {
      return { parent: context.list, before: null };
    }

    const slot = settledRect(drag.placeholder);

    // Horizontal neighbor moves react at the gap next to the placeholder so
    // a short swipe left/right reorders the card.
    if (Math.abs(probe.y - (slot.top + slot.bottom) / 2) <= slot.height / 2 + DROP_HYSTERESIS) {
      if (currentIndex < candidates.length) {
        const next = settledRect(candidates[currentIndex]);
        if (Math.abs(next.top - slot.top) <= 4 &&
            probe.x > (slot.right + next.left) / 2 + DROP_HYSTERESIS) {
          return { parent: context.list, before: candidates[currentIndex + 1] };
        }
      }
      if (currentIndex > 0) {
        const prev = settledRect(candidates[currentIndex - 1]);
        if (Math.abs(prev.top - slot.top) <= 4 &&
            probe.x < (prev.right + slot.left) / 2 - DROP_HYSTERESIS) {
          return { parent: context.list, before: candidates[currentIndex - 1] };
        }
      }
    }

    // Row and cross-category moves.
    const rows = [];
    for (let index = 0; index < candidates.length; index += 1) {
      const rect = settledRect(candidates[index]);
      const row = rows[rows.length - 1];
      if (!row || Math.abs(rect.top - row.top) > 4) {
        rows.push({ top: rect.top, bottom: rect.bottom, start: index, count: 0 });
      }
      rows[rows.length - 1].bottom = Math.max(rows[rows.length - 1].bottom, rect.bottom);
      rows[rows.length - 1].count += 1;
    }

    let rawIndex;
    const lastRow = rows[rows.length - 1];
    if (probe.y > lastRow.bottom + DROP_HYSTERESIS) {
      rawIndex = candidates.length;
    } else {
      let targetRow = rows[0];
      let nearestDistance = Infinity;
      for (const row of rows) {
        const distance = Math.abs(probe.y - (row.top + row.bottom) / 2);
        if (distance < nearestDistance) {
          nearestDistance = distance;
          targetRow = row;
        }
      }
      rawIndex = targetRow.start + targetRow.count;
      for (let offset = 0; offset < targetRow.count; offset += 1) {
        const rect = settledRect(candidates[targetRow.start + offset]);
        if (probe.x < rect.left + rect.width / 2) {
          rawIndex = targetRow.start + offset;
          break;
        }
      }
    }

    if (rawIndex !== currentIndex) {
      const targetRect = settledRect(
        rawIndex < candidates.length
          ? candidates[rawIndex]
          : candidates[candidates.length - 1]);
      const sameRow = Math.abs(targetRect.top - slot.top) <= 4;
      let allowed;
      if (sameRow) {
        // Far jump across the row; keep the pointer inside the row so
        // dragging up into the header does not shuffle the first row.
        allowed = Math.abs(rawIndex - currentIndex) > 1 &&
          probe.y >= targetRect.top - DROP_HYSTERESIS &&
          probe.y <= targetRect.bottom + DROP_HYSTERESIS;
      } else {
        // Row change: the pointer must clear the gap between the rows.
        allowed = slot.bottom <= targetRect.top
          ? probe.y > (slot.bottom + targetRect.top) / 2 + DROP_HYSTERESIS
          : probe.y < (targetRect.bottom + slot.top) / 2 - DROP_HYSTERESIS;
      }
      if (!allowed) rawIndex = currentIndex;
    }
    return {
      parent: context.list,
      before: rawIndex >= candidates.length ? null : candidates[rawIndex]
    };
  }

  function updateDropPosition(pointerX, pointerY) {
    if (!drag) return;
    const probe = dragProbe(pointerX, pointerY);
    const next = drag.kind === "category"
      ? categoryDropPosition(probe)
      : bookmarkDropPosition(probe);
    if (!next) return;

    const previousParent = drag.placeholder.parentNode;
    const nodes = dragReflowNodes(drag.kind, previousParent, next.parent);
    const before = captureReflow(nodes);
    if (movePlaceholderTo(next.parent, next.before)) {
      animateReflow(before, nodes);
    }
  }

  function moveDragSource(pointerX, pointerY) {
    drag.source.style.left = (pointerX - drag.offsetX) + "px";
    drag.source.style.top = (pointerY - drag.offsetY) + "px";
  }

  function makeDragPlaceholder(source) {
    const placeholder = source.cloneNode(true);
    placeholder.classList.add("drag-placeholder");
    placeholder.removeAttribute("id");
    placeholder.setAttribute("aria-hidden", "true");
    for (const input of placeholder.querySelectorAll("input")) input.tabIndex = -1;
    for (const button of placeholder.querySelectorAll("button")) button.tabIndex = -1;
    return placeholder;
  }

  function beginDrag(pointerEvent, kind, category, bookmark) {
    const source = kind === "category" ? categoryNodes.get(category) : bookmarkNodes.get(bookmark);
    if (!source) return false;

    const rect = source.getBoundingClientRect();
    const placeholder = makeDragPlaceholder(source);
    source.parentNode.insertBefore(placeholder, source.nextSibling);

    source.classList.add("is-dragging");
    source.style.position = "fixed";
    source.style.zIndex = "40";
    source.style.width = rect.width + "px";
    source.style.height = rect.height + "px";
    source.style.left = rect.left + "px";
    source.style.top = rect.top + "px";
    source.style.pointerEvents = "none";
    source.style.willChange = "left, top";

    drag = {
      kind,
      category,
      bookmark,
      source,
      placeholder,
      offsetX: pointerEvent.clientX - rect.left,
      offsetY: pointerEvent.clientY - rect.top,
      width: rect.width,
      height: rect.height,
      frame: 0,
      pendingX: pointerEvent.clientX,
      pendingY: pointerEvent.clientY,
      originalParent: placeholder.parentNode,
      originalNext: placeholder.nextSibling
    };
    document.body.classList.add("is-dragging");
    return true;
  }

  function syncDraftFromDom() {
    const categories = Array.from(elements.categories.querySelectorAll(":scope > .category"))
      .filter((node) => !node.classList.contains("drag-placeholder"))
      .map((node) => nodeCategories.get(node))
      .filter(Boolean);
    draft.categories.splice(0, draft.categories.length, ...categories);
    for (const category of categories) {
      const section = categoryNodes.get(category);
      if (!section) continue;
      category.bookmarks = Array.from(section.querySelectorAll(".bookmark-edit"))
        .filter((node) => !node.classList.contains("drag-placeholder"))
        .map((node) => nodeBookmarks.get(node))
        .filter(Boolean);
    }
  }

  function finishDrag(commit) {
    if (!drag) return;
    const current = drag;
    if (current.frame) {
      cancelAnimationFrame(current.frame);
      current.frame = 0;
      if (commit) updateDropPosition(current.pendingX, current.pendingY);
    }
    drag = null;
    clearAnimations();

    if (!commit) {
      if (current.originalNext && current.originalNext.parentNode === current.originalParent) {
        current.originalParent.insertBefore(current.placeholder, current.originalNext);
      } else {
        current.originalParent.append(current.placeholder);
      }
    }

    current.placeholder.replaceWith(current.source);
    current.source.classList.remove("is-dragging");
    current.source.removeAttribute("style");
    document.body.classList.remove("is-dragging");

    if (commit) {
      syncDraftFromDom();
      updateStructureControls();
      refreshStructureDirty();
      updateChrome();
    }
  }

  function installDirectDrag(dragArea, kind, category, bookmark) {
    dragArea.addEventListener("pointerdown", (downEvent) => {
      if (busy || downEvent.button !== 0 || isInteractive(downEvent.target)) return;
      if (downEvent.target.closest(".drag-handle")) downEvent.preventDefault();

      const pointerId = downEvent.pointerId;
      const startX = downEvent.clientX;
      const startY = downEvent.clientY;
      let started = false;

      try {
        dragArea.setPointerCapture(pointerId);
      } catch {
        return;
      }

      const onMove = (moveEvent) => {
        if (!started && Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < 5) {
          return;
        }
        if (!started) {
          started = beginDrag(moveEvent, kind, category, bookmark);
          if (!started) return;
        }
        moveDragSource(moveEvent.clientX, moveEvent.clientY);
        drag.pendingX = moveEvent.clientX;
        drag.pendingY = moveEvent.clientY;
        if (!drag.frame) {
          drag.frame = requestAnimationFrame(() => {
            if (!drag) return;
            drag.frame = 0;
            updateDropPosition(drag.pendingX, drag.pendingY);
          });
        }
      };

      const cleanup = () => {
        dragArea.removeEventListener("pointermove", onMove);
        dragArea.removeEventListener("pointerup", onUp);
        dragArea.removeEventListener("pointercancel", onCancel);
        if (dragArea.hasPointerCapture?.(pointerId)) dragArea.releasePointerCapture(pointerId);
      };
      const onUp = () => {
        cleanup();
        if (started) finishDrag(true);
      };
      const onCancel = () => {
        cleanup();
        if (started) finishDrag(false);
      };

      dragArea.addEventListener("pointermove", onMove);
      dragArea.addEventListener("pointerup", onUp);
      dragArea.addEventListener("pointercancel", onCancel);
    });
  }

  function isInteractive(target) {
    if (target.closest(".drag-handle")) return false;
    return Boolean(target.closest("input, button, a, textarea, select"));
  }

  function restoreScrollPosition(x, y) {
    const restore = () => window.scrollTo({ left: x, top: y, behavior: "auto" });
    restore();
    requestAnimationFrame(() => {
      restore();
      requestAnimationFrame(restore);
    });
  }

  async function enter() {
    const scrollX = window.scrollX;
    const scrollY = window.scrollY;
    try {
      // Initialization can fail before buildEditor; every partial step must roll back.
      app.enterEditing();
      // Controls need the current draft and node maps, even before rendering starts.
      resetNodeMaps();
      draft = app.getDraft();
      captureDirtyBaseline();
      editorEmpty = null;
      installControls();
      busy = true;
      elements.categories.inert = true;
      updateStructureControls();
      updateChrome();
      await buildEditor();
      busy = false;
      elements.categories.inert = false;
      updateStructureControls();
      updateChrome();
      app.setStatus("");
      restoreScrollPosition(scrollX, scrollY);
    } catch (error) {
      busy = false;
      elements.categories.inert = false;
      buildGeneration += 1;
      try {
        app.exitEditing();
      } finally {
        removeControls();
      }
      throw error;
    }
  }

  function cancelEditing() {
    if (busy) return;
    const scrollX = window.scrollX;
    const scrollY = window.scrollY;
    const restoreScroll = () => restoreScrollPosition(scrollX, scrollY);
    app.exitEditing(undefined, { onComplete: restoreScroll });
    removeControls();
    app.setStatus("");
    restoreScroll();
  }

  function validateDraft() {
    for (const category of draft.categories) {
      const categoryName = category.name.trim();
      if (!categoryName) return "分类名称不能为空";
      if (Array.from(categoryName).length > 100) return "分类名称不能超过 100 个字符";
      for (const bookmark of category.bookmarks) {
        const bookmarkName = bookmark.name.trim();
        if (!bookmarkName) return "书签名称不能为空";
        if (Array.from(bookmarkName).length > 100) return "书签名称不能超过 100 个字符";
        if (Array.from(bookmark.description || "").length > 240) {
          return "“" + bookmarkName + "”的介绍不能超过 240 个字符";
        }
        if (!app.safeURL(bookmark.url)) {
          return "“" + bookmarkName + "”的地址必须是有效的 http:// 或 https:// 链接";
        }
        if (!/^[A-Za-z0-9_-]*$/.test(bookmark.icon || "")) {
          return "书签数据中的图标标识格式无效";
        }
        if (Array.from(bookmark.icon || "").length > 100) {
          return "书签数据中的图标标识过长";
        }
      }
    }
    return "";
  }

  async function saveEditing() {
    if (busy) return;
    const validationError = validateDraft();
    if (validationError) {
      window.AppToast.show("保存失败：" + validationError, "error");
      return;
    }

    busy = true;
    updateChrome();
    updateStructureControls();
    const stopBusy = window.AppToast.busy(saveButton, "保存中");
    app.setStatus("");
    try {
      const payload = app.cloneNavigation(draft);
      const confirmed = await window.NavData.save(payload, { etag: app.getEditETag() });
      busy = false;
      const scrollX = window.scrollX;
      const scrollY = window.scrollY;
      const restoreScroll = () => restoreScrollPosition(scrollX, scrollY);
      app.exitEditing(confirmed, { onComplete: restoreScroll });
      removeControls();
      window.AppToast.show("导航设置已保存", "success");
      restoreScroll();
    } catch (error) {
      busy = false;
      stopBusy();
      updateChrome();
      updateStructureControls();
      if (error.status === 412 || error.code === "RELOAD_REQUIRED") {
        window.AppToast.show("服务器导航已有更新，未覆盖你的草稿。请先记录更改，退出编辑后刷新再编辑。", "error");
        return;
      }
      if (error.message !== "unauthorized") {
        window.AppToast.show("保存失败：" + error.message, "error");
      }
    }
  }

  window.NavigationEditor = {
    enter, exit: cancelEditing,
    reset() {
      busy = false;
      draft = { categories: [] };
      buildGeneration += 1;
      resetDirtyTracking();
      elements.categories.inert = false;
      window.onbeforeunload = null;
      removeControls();
    }
  };
})();

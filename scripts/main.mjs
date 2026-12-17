/**
 * 🔥 Settings Search
 * Replaces CategoryBrowser#_onSearchFilter — the shared search used by Game Settings,
 * Configure Controls, Default Sheets and Tour Management.
 *
 * Core behaviour it fixes:
 *  - a category (module) only matched if one of its *settings* matched, so typing a module
 *    name gave [0] everywhere;
 *  - categories with zero matches stayed in the sidebar as noise;
 *  - only one category was visible at a time, so you had to click through the list to find
 *    where the matches actually are;
 *  - the query was a single literal substring: "dice color" never matched "Color of the dice";
 *  - the current value of a setting was never searched, and the query was forgotten as soon as
 *    the window closed.
 */

const MODULE_ID = "burn-settings-search";

/**
 * Text inside these elements is never highlighted: a <mark> would break the CSS of a <style> or vanish
 * inside SVG. Hints in Configure Controls and Tours are rendered as raw HTML, so any of these can occur.
 */
const NO_HIGHLIGHT_IN = "script, style, template, textarea, noscript, svg, math";

/** The query as typed, per window: core only keeps the copy with diacritics stripped ("й" → "и"). */
const TYPED_QUERIES = new WeakMap();

/** How many matched values are listed under a setting. */
const MAX_LISTED_VALUES = 6;

/* -------------------------------------------- */
/*  Setup                                       */
/* -------------------------------------------- */

Hooks.once("init", () => {
  registerSettings();
  patchCategoryBrowser();
});

function registerSettings() {
  const register = (key, defaultValue) => game.settings.register(MODULE_ID, key, {
    name: `BSS.Settings.${key}.name`,
    hint: `BSS.Settings.${key}.hint`,
    scope: "client",
    config: true,
    type: Boolean,
    default: defaultValue
  });
  register("flatResults", true);
  register("hideEmptyCategories", true);
  register("highlight", true);
  register("searchIds", true);
  register("matchValues", true);
  register("rememberQuery", true);

  // The last query used in each browser window, keyed by application id.
  game.settings.register(MODULE_ID, "savedQueries", {
    scope: "client",
    config: false,
    type: Object,
    default: {}
  });
}

function setting(key, fallback=true) {
  try { return game.settings.get(MODULE_ID, key); }
  catch { return fallback; }
}

function options() {
  return {
    flat: setting("flatResults"),
    hideEmpty: setting("hideEmptyCategories"),
    highlight: setting("highlight"),
    ids: setting("searchIds"),
    values: setting("matchValues"),
    remember: setting("rememberQuery")
  };
}

/**
 * Install our behaviour on the shared base class.
 * SearchFilter binds `this._onSearchFilter` when the Application is constructed, so this must
 * run before any category browser is opened — the init hook is early enough.
 */
function patchCategoryBrowser() {
  const cls = foundry.applications?.api?.CategoryBrowser;
  if ( !cls ) {
    console.error(`${MODULE_ID} | CategoryBrowser not found — core search left untouched.`);
    return;
  }
  const useLibWrapper = game.modules.get("lib-wrapper")?.active;

  /**
   * Patch one prototype method, keeping the core implementation reachable as the first argument.
   * @param {string} method  Name of the method on CategoryBrowser.prototype
   * @param {Function} implementation  (core, ...args) => result
   */
  const patch = (method, implementation) => {
    const core = cls.prototype[method];
    if ( useLibWrapper ) {
      libWrapper.register(MODULE_ID, `foundry.applications.api.CategoryBrowser.prototype.${method}`,
        function(wrapped, ...args) { return implementation.call(this, wrapped, ...args); }, "MIXED");
    }
    else cls.prototype[method] = function(...args) { return implementation.call(this, core, ...args); };
  };

  // Never let a failure here break the settings window: fall back to core behaviour.
  patch("_onSearchFilter", function(core, event, query, rgx, html) {
    // The search is debounced: the window may have closed in the meantime.
    if ( !this.element ) return;
    try { return onSearchFilter.call(this, query, html); }
    catch(error) {
      console.error(`${MODULE_ID} | search failed, falling back to core behaviour`, error);
      resetSearchState(this.element);
      return core.call(this, event, query, rgx, html);
    }
  });

  patch("_onRender", async function(core, context, renderOptions) {
    await core.call(this, context, renderOptions);
    try { setupSearchControls.call(this); }
    catch(error) { console.error(`${MODULE_ID} | could not set up search controls`, error); }
  });
}

/* -------------------------------------------- */
/*  Search                                      */
/* -------------------------------------------- */

/** Normalize a string for comparison the same way core does, plus case folding. */
function clean(value) {
  return foundry.applications.ux.SearchFilter.cleanQuery(String(value ?? "")).toLowerCase();
}

/** Identify a browser window for the purpose of remembering its query. */
function browserId(app) {
  return app.options?.id ?? app.constructor.name;
}

/**
 * The replacement for CategoryBrowser#_onSearchFilter.
 * @this {foundry.applications.api.CategoryBrowser}
 * @param {string} query  The cleaned query string
 * @param {HTMLElement} html  The `main` application part
 */
function onSearchFilter(query, html) {
  const root = this.element;
  const opts = options();
  const tokens = clean(query).split(/\s+/).filter(t => t.length);
  const searching = tokens.length > 0;
  const marks = opts.highlight && searching ? tokens : [];

  const typed = root.querySelector("input[type=search]")?.value.trim() ?? "";
  const shownQuery = foundry.applications.ux.SearchFilter.cleanQuery(typed) === query ? typed : query;
  TYPED_QUERIES.set(this, shownQuery);

  const container = html.querySelector(".categories") ?? html;
  const sections = Array.from(html.querySelectorAll("section[data-category]"));
  const counts = {};
  let total = 0;
  let matchedCategories = 0;
  let firstMatch = null;

  for ( const section of sections ) {
    const id = section.dataset.category;
    const button = root.querySelector(`nav.tabs button[data-tab="${CSS.escape(id)}"]`);
    const labelEl = button?.querySelector(":scope > span:not([data-count])") ?? null;
    const label = labelEl?.textContent ?? "";
    // A category matches on its visible title and, optionally, its package id.
    const categoryHay = `${clean(label)} ${opts.ids ? clean(id) : ""}`;

    let count = 0;
    for ( const entry of section.querySelectorAll(".form-group:not([data-bulk-actions])") ) {
      const entryLabel = entry.querySelector(":scope > label, :scope > span.label");
      const entryHint = entry.querySelector(":scope > .hint");
      const values = opts.values && searching ? valueTexts(entry) : [];
      const haystack = [
        entryLabel?.textContent,
        entryHint?.textContent,
        ...values,
        ...Array.from(entry.querySelectorAll("[data-searchable]")).map(e => e.textContent),
        ...Array.from(entry.querySelectorAll("button")).map(e => e.textContent),
        ...(opts.ids ? [
          ...Array.from(entry.querySelectorAll("[name]")).map(e => e.getAttribute("name")),
          entry.dataset.key ?? "",
          entry.dataset.actionId ?? ""
        ] : [])
      ].map(clean).join(" ");

      // Every token must be found — either on the entry itself or on its category, so that
      // "burnhub tiles" and "dice color" both work.
      const isMatch = !searching || tokens.every(t => haystack.includes(t) || categoryHay.includes(t));
      entry.hidden = !isMatch;
      if ( isMatch ) count++;
      highlight(entryLabel, isMatch ? marks : []);
      highlight(entryHint, isMatch ? marks : []);
      // A dropdown option or a field value cannot hold a <mark>, so name the matched values below
      // the control instead.
      renderValueHint(entry, isMatch ? values.filter(v => tokens.some(t => clean(v).includes(t))) : [], marks);
    }

    counts[id] = count;
    total += count;
    if ( count ) {
      matchedCategories++;
      firstMatch ??= id;
    }

    // Bulk-action rows follow their category
    for ( const bulk of section.querySelectorAll(".form-group[data-bulk-actions]") ) bulk.hidden = !count;

    // Sidebar entry for this category
    if ( button ) {
      const countEl = button.querySelector(":scope > span[data-count]");
      if ( countEl ) countEl.innerText = `[${count}]`;
      button.classList.toggle("no-matches", count === 0);
      button.hidden = searching && !count && opts.hideEmpty;
      highlight(labelEl, count ? marks : []);
    }

    // In flat mode a category is a block in one long list; otherwise the tab CSS rules apply
    section.hidden = searching && opts.flat && !count;
    ensureHeading(section, label);
  }

  // Flat result list
  container.classList.toggle("bss-flat", searching && opts.flat);
  root.classList.toggle("bss-searching", searching);

  // Otherwise, don't leave the user staring at an empty tab
  if ( searching && !opts.flat && firstMatch ) {
    const active = this.tabGroups?.categories ?? root.querySelector("nav.tabs button.active")?.dataset.tab;
    if ( !counts[active] ) {
      try { this.changeTab(firstMatch, "categories"); }
      catch(error) { console.warn(`${MODULE_ID} | could not switch to category "${firstMatch}"`, error); }
    }
  }

  renderEmptyState(container, searching && !total ? shownQuery : null);
  updateSearchBar(root, searching, total, matchedCategories);
  if ( opts.remember ) saveQuery(browserId(this), shownQuery);
}

/**
 * Undo what an earlier search pass changed outside the entries, so core's filter starts from a clean
 * window when ours fails halfway.
 * @param {HTMLElement} root  The application element
 */
function resetSearchState(root) {
  try {
    root.classList.remove("bss-searching");
    root.querySelector(".categories")?.classList.remove("bss-flat");
    for ( const el of root.querySelectorAll("section[data-category][hidden], nav.tabs button[hidden]") ) {
      el.hidden = false;
    }
    root.querySelector(".bss-no-results")?.remove();
    const bar = root.querySelector(".bss-search-bar");
    if ( bar ) bar.hidden = true;
  } catch(error) { console.warn(`${MODULE_ID} | could not reset the search state`, error); }
}

/** Current values a user would recognize: field contents and dropdown options. */
function valueTexts(entry) {
  const texts = new Set();
  for ( const option of entry.querySelectorAll("option") ) texts.add(option.textContent);
  // Passwords and hidden fields are never searched: a match would print them in plain text.
  const skip = ["checkbox", "radio", "range", "password", "hidden"].map(type => `:not([type=${type}])`).join("");
  const inputs = entry.querySelectorAll(`input${skip}, textarea`);
  for ( const input of inputs ) texts.add(input.value);
  return Array.from(texts).filter(text => text?.trim().length);
}

/* -------------------------------------------- */
/*  Search controls                             */
/* -------------------------------------------- */

/** Queries waiting to be stored, per window: one window's save must not cancel another's. */
const PENDING_QUERIES = {};

/** Persist the query for this window; debounced because it runs on every keystroke. */
function saveQuery(id, query) {
  PENDING_QUERIES[id] = query;
  flushQueries();
}

const flushQueries = foundry.utils.debounce(() => {
  try {
    const saved = foundry.utils.deepClone(game.settings.get(MODULE_ID, "savedQueries") ?? {});
    let changed = false;
    for ( const [id, query] of Object.entries(PENDING_QUERIES) ) {
      delete PENDING_QUERIES[id];
      if ( (saved[id] ?? "") === query ) continue;
      if ( query ) saved[id] = query;
      else delete saved[id];
      changed = true;
    }
    if ( changed ) game.settings.set(MODULE_ID, "savedQueries", saved);
  } catch(error) { console.warn(`${MODULE_ID} | could not store the last query`, error); }
}, 800);

/** The query a window was last left with, including one not stored yet. */
function lastQuery(id) {
  if ( id in PENDING_QUERIES ) return PENDING_QUERIES[id];
  return game.settings.get(MODULE_ID, "savedQueries")?.[id];
}

/**
 * Add the reset button, the Escape shortcut and restore the previous query.
 * Runs after every render: the sidebar markup — and with it the search input — is rebuilt each time.
 * @this {foundry.applications.api.CategoryBrowser}
 */
function setupSearchControls() {
  const root = this.element;
  const input = root.querySelector("input[type=search]");
  // Core refills the field with the stripped query on every render: put back what was typed.
  const typed = TYPED_QUERIES.get(this);
  if ( input?.value && typed && (foundry.applications.ux.SearchFilter.cleanQuery(typed) === input.value) ) {
    input.value = typed;
  }
  // A partial re-render may leave the sidebar — and our controls — untouched.
  if ( !input || input.dataset.bssBound ) return;
  input.dataset.bssBound = "1";
  root.querySelector(".bss-search-bar")?.remove();

  // Escape clears the query instead of closing the window — unless there is nothing to clear.
  input.addEventListener("keydown", event => {
    if ( (event.key !== "Escape") || !input.value ) return;
    event.preventDefault();
    event.stopPropagation();
    this.search("");
    input.focus();
  });

  // A result summary with an always-visible reset control, below the search field.
  const bar = document.createElement("div");
  bar.className = "bss-search-bar";
  bar.hidden = true;
  const summary = document.createElement("span");
  summary.className = "bss-summary";
  const reset = document.createElement("button");
  reset.type = "button";
  reset.className = "bss-reset";
  reset.innerHTML = `<i class="fa-solid fa-xmark" inert></i> <span>${game.i18n.localize("BSS.Reset")}</span>`;
  reset.addEventListener("click", () => {
    this.search("");
    input.focus();
  });
  bar.append(summary, reset);
  (input.closest("search") ?? input).after(bar);

  // In the flat result list every category is already on screen, so switching tabs looks like
  // nothing happened: scroll to the clicked category instead.
  root.querySelector("nav.tabs")?.addEventListener("click", event => {
    const button = event.target.closest("button[data-tab]");
    if ( button ) scrollToCategory(root, button.dataset.tab);
  });

  // Restore the query this window was last closed with.
  if ( setting("rememberQuery") && !input.value ) {
    const saved = lastQuery(browserId(this));
    if ( saved ) this.search(saved);
  }
}

/**
 * Bring a category block into view inside the flat result list.
 * @param {HTMLElement} root  The application element
 * @param {string} id  The category id
 */
function scrollToCategory(root, id) {
  const container = root.querySelector(".categories.bss-flat");
  const section = container?.querySelector(`section[data-category="${CSS.escape(id)}"]`);
  if ( !section || section.hidden ) return;
  // Measured after the click has been handled, once tab classes are settled.
  requestAnimationFrame(() => {
    const delta = section.getBoundingClientRect().top - container.getBoundingClientRect().top;
    const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
    container.scrollTo({top: container.scrollTop + delta, behavior: reduceMotion ? "auto" : "smooth"});
    section.classList.add("bss-jumped");
    setTimeout(() => section.classList.remove("bss-jumped"), 800);
  });
}

/* -------------------------------------------- */

function updateSearchBar(root, searching, total, categories) {
  const bar = root.querySelector(".bss-search-bar");
  if ( !bar ) return;
  bar.hidden = !searching;
  if ( !searching ) return;
  const summary = bar.querySelector(".bss-summary");
  if ( summary ) summary.textContent = game.i18n.format("BSS.Summary", {total, categories});
}

/* -------------------------------------------- */
/*  Presentation helpers                        */
/* -------------------------------------------- */

/** Give each category block a title, shown only while results are listed flat. */
function ensureHeading(section, label) {
  if ( !label || section.querySelector(":scope > .bss-cat-heading") ) return;
  const heading = document.createElement("h3");
  heading.className = "bss-cat-heading";
  heading.textContent = label;
  section.prepend(heading);
}

/** List the values of this setting that matched, since <option> and <input> cannot hold a <mark>. */
function renderValueHint(entry, values, marks) {
  let element = entry.querySelector(":scope > .bss-value-hint");
  if ( !values.length ) {
    element?.remove();
    return;
  }
  if ( !element ) {
    element = document.createElement("p");
    element.className = "bss-value-hint";
    entry.append(element);
  }
  const listed = values.slice(0, MAX_LISTED_VALUES);
  const suffix = values.length > listed.length ? ` +${values.length - listed.length}` : "";
  const text = game.i18n.format("BSS.ValueHint", {values: listed.join(", ")}) + suffix;
  if ( element.dataset.bssText !== text ) {
    element.textContent = text;
    element.dataset.bssText = text;
  }
  highlight(element, marks);
}

/**
 * Wrap every occurrence of the search tokens in <mark>, or remove the marks again.
 * Marks are unwrapped in place rather than by re-assigning innerHTML: re-parsing raw-HTML hints would
 * re-run their inline handlers, reload their images and drop listeners on every keystroke.
 */
function highlight(element, tokens) {
  if ( !element ) return;
  const existing = element.querySelectorAll("mark.bss-hit");
  if ( existing.length ) {
    for ( const mark of existing ) mark.replaceWith(...mark.childNodes);
    element.normalize();
  }
  if ( !tokens.length ) return;
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, {
    acceptNode: node => node.parentElement?.closest(NO_HIGHLIGHT_IN)
      ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT
  });
  const textNodes = [];
  while ( walker.nextNode() ) textNodes.push(walker.currentNode);
  for ( const node of textNodes ) markTextNode(node, tokens);
}

/**
 * Wrap the matches inside one text node. Matching ignores case and diacritics, like the search
 * itself, while the visible text stays exactly as it was.
 */
function markTextNode(node, tokens) {
  const text = node.nodeValue;
  // The folded copy of the text, and for each of its characters the span it came from.
  let folded = "";
  const starts = [];
  const ends = [];
  let offset = 0;
  for ( const char of text ) {
    const plain = char.stripDiacritics().toLowerCase();
    // A lone combining mark folds to nothing: keep it with the character before.
    if ( !plain && ends.length ) ends[ends.length - 1] = offset + char.length;
    for ( let i = 0; i < plain.length; i++ ) {
      starts.push(offset);
      ends.push(offset + char.length);
    }
    folded += plain;
    offset += char.length;
  }

  const longestFirst = tokens.slice().sort((a, b) => b.length - a.length);
  const parts = [];
  let done = 0;
  for ( let i = 0; i < folded.length; ) {
    const token = longestFirst.find(t => folded.startsWith(t, i));
    if ( !token ) {
      i++;
      continue;
    }
    const start = Math.max(starts[i], done);
    const end = ends[i + token.length - 1];
    i += token.length;
    if ( end <= start ) continue;
    const mark = document.createElement("mark");
    mark.className = "bss-hit";
    mark.textContent = text.slice(start, end);
    parts.push(text.slice(done, start), mark);
    done = end;
  }
  if ( !parts.length ) return;
  parts.push(text.slice(done));
  node.replaceWith(...parts.filter(part => part !== ""));
}

/** Say so when nothing matched, instead of showing a blank pane. */
function renderEmptyState(container, query) {
  let element = container.querySelector(":scope > .bss-no-results");
  if ( !query ) {
    element?.remove();
    return;
  }
  if ( !element ) {
    element = document.createElement("div");
    element.className = "bss-no-results";
    container.append(element);
  }
  element.textContent = game.i18n.format("BSS.NoResults", {query});
}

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
 *  - the query was a single literal substring: "dice color" never matched "Color of the dice".
 */

const MODULE_ID = "burn-settings-search";

/** Original innerHTML of elements we inject <mark> into. @type {WeakMap<HTMLElement, string>} */
const ORIGINAL_HTML = new WeakMap();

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
}

function options() {
  const get = key => {
    try { return game.settings.get(MODULE_ID, key); }
    catch { return true; }
  };
  return {
    flat: get("flatResults"),
    hideEmpty: get("hideEmptyCategories"),
    highlight: get("highlight"),
    ids: get("searchIds")
  };
}

/**
 * Install the replacement search handler on the shared base class.
 * SearchFilter binds `this._onSearchFilter` when the Application is constructed, so this must
 * run before any category browser is opened — the init hook is early enough.
 */
function patchCategoryBrowser() {
  const path = "foundry.applications.api.CategoryBrowser.prototype._onSearchFilter";
  const cls = foundry.applications?.api?.CategoryBrowser;
  if ( !cls ) {
    console.error(`${MODULE_ID} | CategoryBrowser not found — core search left untouched.`);
    return;
  }
  const core = cls.prototype._onSearchFilter;

  // Never let a failure here break the settings window: fall back to the core implementation.
  const safe = function(fallback, event, query, rgx, html) {
    try { return onSearchFilter.call(this, query, html); }
    catch(error) {
      console.error(`${MODULE_ID} | search failed, falling back to core behaviour`, error);
      return fallback.call(this, event, query, rgx, html);
    }
  };

  if ( game.modules.get("lib-wrapper")?.active ) {
    libWrapper.register(MODULE_ID, path, function(wrapped, event, query, rgx, html) {
      return safe.call(this, wrapped, event, query, rgx, html);
    }, "MIXED");
  }
  else {
    cls.prototype._onSearchFilter = function(event, query, rgx, html) {
      return safe.call(this, core, event, query, rgx, html);
    };
  }
}

/* -------------------------------------------- */
/*  Search                                      */
/* -------------------------------------------- */

/** Normalize a string for comparison the same way core does, plus case folding. */
function clean(value) {
  return foundry.applications.ux.SearchFilter.cleanQuery(String(value ?? "")).toLowerCase();
}

const escapeRegExp = RegExp.escape ?? (s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));

function escapeHTML(text) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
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

  const container = html.querySelector(".categories") ?? html;
  const sections = Array.from(html.querySelectorAll("section[data-category]"));
  const counts = {};
  let total = 0;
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
      const haystack = [
        entryLabel?.textContent,
        entryHint?.textContent,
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
      if ( opts.highlight || ORIGINAL_HTML.has(entryLabel) ) {
        highlight(entryLabel, isMatch ? marks : []);
        highlight(entryHint, isMatch ? marks : []);
      }
    }

    counts[id] = count;
    total += count;
    if ( count && !firstMatch ) firstMatch = id;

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

  renderEmptyState(container, searching && !total ? query : null);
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

/** Wrap every occurrence of the search tokens in <mark>, or restore the untouched markup. */
function highlight(element, tokens) {
  if ( !element ) return;
  if ( !ORIGINAL_HTML.has(element) ) {
    if ( !tokens.length ) return;
    ORIGINAL_HTML.set(element, element.innerHTML);
  }
  const original = ORIGINAL_HTML.get(element);
  if ( !tokens.length ) {
    if ( element.innerHTML !== original ) element.innerHTML = original;
    return;
  }
  element.innerHTML = original;
  const pattern = tokens.slice().sort((a, b) => b.length - a.length).map(escapeRegExp).join("|");
  const rgx = new RegExp(`(${pattern})`, "gi");
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const textNodes = [];
  while ( walker.nextNode() ) textNodes.push(walker.currentNode);
  for ( const node of textNodes ) {
    rgx.lastIndex = 0;
    if ( !rgx.test(node.nodeValue) ) continue;
    rgx.lastIndex = 0;
    const replacement = document.createElement("span");
    replacement.innerHTML = escapeHTML(node.nodeValue).replace(rgx, '<mark class="bss-hit">$&</mark>');
    node.replaceWith(...replacement.childNodes);
  }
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

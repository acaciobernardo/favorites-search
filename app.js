let favorites = [];
let history = [];
let descriptions = {};
let tagsByUrl = {};
let collections = [];
let activeView = "todos";
let activeSource = "todos";
let renderedResults = [];
let selectedIndex = -1;
let editingFavorite = null;
let editingCollection = null;
let selectedContextFavorite = null;
let selectedContextItem = null;
let searchTimer = null;

const STORAGE_DESCRIPTIONS = "pageDescriptions";
const STORAGE_TAGS = "favoritesSearchTags";
const STORAGE_COLLECTIONS = "favoritesSearchCollections";
const ICON_RETRY_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
const expandedDomains = new Set();
const iconResolutionCache = new Map();
const iconSourceState = new WeakMap();

const searchInput = document.querySelector("#search");
const resultsList = document.querySelector("#results-list");
const recentList = document.querySelector("#recent-list");
const status = document.querySelector("#status");
const quickGrid = document.querySelector("#quick-grid");
const favoriteModal = document.querySelector("#favorite-modal");
const favoriteForm = document.querySelector("#favorite-form");
const favoriteNameInput = document.querySelector("#favorite-name");
const favoriteUrlInput = document.querySelector("#favorite-url");
const favoriteTagsInput = document.querySelector("#favorite-tags");
const favoriteError = document.querySelector("#favorite-error");
const contextMenu = document.querySelector("#context-menu");

function normalize(value) {
  return String(value || "").toLocaleLowerCase("pt-PT").normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

function stripQuery(url) {
  return String(url || "").split(/[?#]/)[0];
}

function getHostname(url) {
  try { return new URL(url).hostname; } catch { return url || ""; }
}

function flattenFavorites(node, output = [], folder = "") {
  if (Array.isArray(node)) {
    node.forEach(child => flattenFavorites(child, output, folder));
    return output;
  }
  if (!node || typeof node !== "object") return output;
  if (node.url) output.push({ id: node.id, title: node.title || node.url, url: node.url, folder, source: "favorites" });
  const nextFolder = node.title ? (folder ? `${folder} / ${node.title}` : node.title) : folder;
  (node.children || []).forEach(child => flattenFavorites(child, output, nextFolder));
  return output;
}

function findBookmarkBar(node) {
  if (Array.isArray(node)) {
    for (const child of node) {
      const match = findBookmarkBar(child);
      if (match) return match;
    }
    return null;
  }
  if (!node || typeof node !== "object") return null;
  if (node.id === "bookmark_bar" || /barra de favoritos|favorites bar|bookmark bar/i.test(node.title || "")) return node;
  for (const child of node.children || []) {
    const match = findBookmarkBar(child);
    if (match) return match;
  }
  return null;
}

function findFolderByTitle(node, title) {
  if (Array.isArray(node)) {
    for (const child of node) {
      const match = findFolderByTitle(child, title);
      if (match) return match;
    }
    return null;
  }
  if (!node || typeof node !== "object") return null;
  if (!node.url && node.title === title) return node;
  for (const child of node.children || []) {
    const match = findFolderByTitle(child, title);
    if (match) return match;
  }
  return null;
}

function suggestedTags(url) {
  const lower = normalize(url);
  const hostname = normalize(getHostname(url));
  const suggestions = new Set();
  if (hostname.includes("github.com")) suggestions.add("Git").add("Desenvolvimento");
  if (hostname.includes("sharepoint.com")) suggestions.add("SharePoint").add("Documentação");
  if (lower.includes("/swagger-ui/") || lower.includes("swagger")) suggestions.add("API").add("Swagger");
  if (/jira|atlassian/.test(lower)) suggestions.add("Jira").add("Desenvolvimento");
  if (/prod|production|prd/.test(lower)) suggestions.add("Produção");
  if (/desa|dev|desenvolvimento/.test(lower)) suggestions.add("Desenvolvimento");
  if (/saude|health/.test(lower)) suggestions.add("Saúde");
  return [...suggestions];
}

function tagsFor(item) {
  return tagsByUrl[stripQuery(item.url)] || tagsByUrl[item.url] || [];
}

function getDescription(url) {
  return descriptions[url]?.text || descriptions[stripQuery(url)]?.text || "";
}

function parseSearch(query) {
  const operators = { site: [], tag: [], source: [] };
  const text = [];
  String(query || "").replace(/\s+/g, " ").trim().split(" ").forEach(token => {
    const match = /^([a-z]+):(.*)$/i.exec(token);
    if (match && Object.prototype.hasOwnProperty.call(operators, match[1].toLowerCase()) && match[2]) {
      operators[match[1].toLowerCase()].push(normalize(match[2]));
    } else if (token) {
      text.push(normalize(token));
    }
  });
  return { text, ...operators };
}

function findMatches(items, query) {
  const parsed = parseSearch(query);
  return items.map((item, index) => {
    if (parsed.source.length && !parsed.source.includes(item.source === "favorites" ? "favorites" : "history")) return null;
    if (item.source === "favorites" && activeSource === "historico") return null;
    if (item.source === "history" && activeSource === "favoritos") return null;
    const hostname = normalize(getHostname(item.url));
    if (parsed.site.length && !parsed.site.every(site => hostname.includes(site))) return null;
    const itemTags = tagsFor(item).map(normalize);
    if (parsed.tag.length && !parsed.tag.every(tag => itemTags.some(value => value.includes(tag)))) return null;
    const haystack = normalize([
      item.title,
      item.url,
      hostname,
      item.folder,
      getDescription(item.url),
      ...tagsFor(item)
    ].join(" "));
    if (parsed.text.length && !parsed.text.every(term => haystack.includes(term))) return null;
    const title = normalize(item.title);
    let priority = 3;
    if (parsed.text.length && title === parsed.text.join(" ")) priority = 0;
    else if (parsed.text.length && parsed.text.every(term => title.includes(term))) priority = 1;
    else if (parsed.text.length && parsed.text.every(term => normalize(item.url).includes(term))) priority = 2;
    return { item, index, priority };
  }).filter(Boolean)
    .sort((a, b) => a.priority - b.priority || b.item.visitCount - a.item.visitCount || a.index - b.index)
    .map(match => match.item);
}

function createIconText(url) {
  const hostname = getHostname(url);
  const name = hostname.replace(/^www\./, "").split(".")[0];
  return name ? name.slice(0, 2).toUpperCase() : "•";
}

function getCachedPageIcon(url) {
  return descriptions[url]?.icon || descriptions[stripQuery(url)]?.icon || "";
}

function getShortcutIconSources(item, pageUrl) {
  if (pageUrl.hostname.endsWith("kelio.io")) {
    const kelioIcon = `
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
        <rect width="64" height="64" rx="14" fill="#fff"/>
        <ellipse cx="32" cy="32" rx="14" ry="24" fill="#111"/>
        <path d="M32 8c-7 7-7 41 0 48 7-7 7-41 0-48z" fill="#ffd400"/>
        <path d="M32 8c4 9 4 39 0 48" fill="none" stroke="#111" stroke-width="3"/>
      </svg>`;
    return [`data:image/svg+xml,${encodeURIComponent(kelioIcon)}`];
  }
  if (pageUrl.hostname === "pagim.mapfre.rede") {
    const mapfreIcon = `
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
        <rect width="64" height="64" rx="14" fill="#f50946"/>
        <path d="M17 28c5-8 11-8 15 0 4-8 10-8 15 0-5 9-10 13-15 13S22 37 17 28z" fill="#fff"/>
        <path d="M25 42c5 3 9 3 14 0" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round"/>
      </svg>`;
    return [`data:image/svg+xml,${encodeURIComponent(mapfreIcon)}`];
  }

  const { hostname, origin } = pageUrl;
  const originPaths = [
    `${origin}/favicon.ico`,
    `${origin}/favicon.png`,
    `${origin}/favicon.svg`,
    `${origin}/apple-touch-icon.png`,
    `${origin}/apple-touch-icon-precomposed.png`,
    `${origin}/static/favicon.ico`,
    `${origin}/assets/favicon.ico`
  ];
  const publicSources = [
    `https://www.google.com/s2/favicons?domain=${encodeURIComponent(hostname)}&sz=128`,
    `https://www.google.com/s2/favicons?domain_url=${encodeURIComponent(item.url)}&sz=128`,
    `https://t2.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&url=${encodeURIComponent(item.url)}&size=64`,
    `https://icons.duckduckgo.com/ip3/${encodeURIComponent(hostname)}.ico`
  ];
  const internal = /mapfre|\.(rede|local|intranet|internal)$/i.test(hostname) || hostname.split(".").length > 3;
  return internal ? [...originPaths, ...publicSources] : [...publicSources, ...originPaths];
}

async function resolveBestIconUrl(url) {
  try { new URL(url); } catch { return null; }
  const cacheKey = stripQuery(url);
  if (iconResolutionCache.has(cacheKey)) return iconResolutionCache.get(cacheKey);
  const cachedIcon = getCachedPageIcon(url);
  if (cachedIcon) {
    const cachedResolution = Promise.resolve(cachedIcon);
    iconResolutionCache.set(cacheKey, cachedResolution);
    return cachedResolution;
  }
  const resolution = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch(url, { credentials: "include", signal: controller.signal });
      if (!response.ok || !/html/i.test(response.headers.get("content-type") || "")) return null;
      const html = (await response.text()).slice(0, 150000);
      const doc = new DOMParser().parseFromString(html, "text/html");
      const candidates = [...doc.querySelectorAll('link[rel*="icon" i], link[rel*="apple-touch" i]')]
        .map(link => {
          const href = link.getAttribute("href");
          if (!href) return null;
          const dimensions = (link.getAttribute("sizes") || "").split("x");
          const size = parseInt(dimensions[0], 10) || (href.includes("apple") ? 180 : 32);
          try { return { href: new URL(href, url).href, size }; } catch { return null; }
        })
        .filter(Boolean)
        .sort((a, b) => b.size - a.size);
      return candidates[0]?.href || null;
    } catch (error) {
      console.debug("Icon fetch failed for", url, error);
      return null;
    } finally {
      clearTimeout(timer);
    }
  })();
  iconResolutionCache.set(cacheKey, resolution);
  return resolution;
}

function createFaviconElement(url, className) {
  const container = document.createElement("span");
  container.className = className;

  const fallback = document.createElement("span");
  fallback.textContent = createIconText(url);
  container.appendChild(fallback);

  try {
    const pageUrl = new URL(url);
    if (!/^https?:$/.test(pageUrl.protocol)) return container;
    const cachedIcon = getCachedPageIcon(url);
    const sources = [
      ...(cachedIcon ? [cachedIcon] : []),
      ...getShortcutIconSources({ url }, pageUrl)
    ].filter((source, index, all) => source && all.indexOf(source) === index);
    const image = document.createElement("img");
    image.alt = "";
    image.loading = "lazy";
    const state = { sources, sourceIndex: -1, activeSource: "", lastWorkingSource: "" };
    iconSourceState.set(image, state);
    const loadSource = index => {
      if (index >= state.sources.length) {
        if (state.lastWorkingSource && state.activeSource !== state.lastWorkingSource) {
          const lastWorkingSource = state.lastWorkingSource;
          state.lastWorkingSource = "";
          state.sources.push(lastWorkingSource);
          loadSource(state.sources.length - 1);
        } else {
          image.remove();
          fallback.hidden = false;
        }
        return;
      }
      state.sourceIndex = index;
      state.activeSource = state.sources[index];
      image.src = state.activeSource;
    };
    image.addEventListener("load", () => {
      state.lastWorkingSource = state.activeSource;
      fallback.hidden = true;
    });
    image.addEventListener("error", () => {
      loadSource(state.sourceIndex + 1);
    });
    container.appendChild(image);
    loadSource(0);
    const improveIcon = async () => {
      const bestIcon = await resolveBestIconUrl(url);
      if (!bestIcon || !image.isConnected) return;
      let index = state.sources.indexOf(bestIcon);
      if (index < 0) {
        index = state.sourceIndex + 1;
        state.sources.splice(index, 0, bestIcon);
      }
      if (index > state.sourceIndex) loadSource(index);
    };
    if ("IntersectionObserver" in window) {
      const observer = new IntersectionObserver(entries => {
        if (!entries.some(entry => entry.isIntersecting)) return;
        observer.disconnect();
        improveIcon();
      }, { rootMargin: "120px" });
      observer.observe(image);
    } else {
      improveIcon();
    }
  } catch {
    return container;
  }
  return container;
}

function renderQuickItems() {
  const saved = new Set();
  const items = favorites.filter(item => {
    const key = stripQuery(item.url);
    if (saved.has(key)) return false;
    saved.add(key);
    return true;
  }).slice(0, 19);
  quickGrid.replaceChildren();
  items.forEach(item => {
    const link = document.createElement("a");
    link.className = "quick-item";
    link.href = item.url;
    link.target = "_blank";
    link.rel = "noopener";
    const icon = createFaviconElement(item.url, "quick-icon");
    const title = document.createElement("span");
    title.className = "quick-title";
    title.textContent = item.title || getHostname(item.url);
    link.append(icon, title);
    quickGrid.appendChild(link);
  });
  if (!items.length) {
    const empty = document.createElement("span");
    empty.className = "empty";
    empty.textContent = "Os teus favoritos aparecerão aqui.";
    quickGrid.appendChild(empty);
  }
}

function openResult(event, item) {
  if (event.ctrlKey || event.metaKey) window.open(item.url, "_blank", "noopener");
  else window.location.href = item.url;
}

function openResultActions(event, item) {
  event.preventDefault();
  event.stopPropagation();
  const favorite = favorites.find(entry => stripQuery(entry.url) === stripQuery(item.url)) || null;
  selectedContextFavorite = favorite;
  selectedContextItem = item;
  document.querySelector("#edit-result").hidden = !favorite;
  document.querySelector("#remove-result").hidden = !favorite;
  document.querySelector("#save-result").hidden = Boolean(favorite);
  contextMenu.style.left = `${Math.max(8, Math.min(event.clientX, window.innerWidth - 158))}px`;
  contextMenu.style.top = `${Math.max(8, Math.min(event.clientY, window.innerHeight - 124))}px`;
  contextMenu.classList.remove("hidden");
}

function createResultCard(item, index, favoriteUrls) {
  const row = document.createElement("article");
  row.className = `result-row${index === selectedIndex ? " selected" : ""}`;
  row.dataset.index = String(index);

  const link = document.createElement("a");
  link.className = "result-link";
  link.href = item.url;
  link.addEventListener("click", event => {
    event.preventDefault();
    openResult(event, item);
  });
  row.addEventListener("contextmenu", event => openResultActions(event, item));
  const icon = createFaviconElement(item.url, "site-icon");
  const main = document.createElement("div");
  main.className = "result-main";
  const title = document.createElement("div");
  title.className = "result-title";
  title.textContent = item.title || item.url;
  const domain = document.createElement("div");
  domain.className = "result-domain";
  domain.textContent = item.url;
  domain.title = item.url;
  main.append(title, domain);
  const description = getDescription(item.url);
  if (description) {
    const descriptionElement = document.createElement("div");
    descriptionElement.className = "result-description";
    descriptionElement.textContent = description;
    main.appendChild(descriptionElement);
  }
  const itemTags = tagsFor(item);
  if (itemTags.length) {
    const tagList = document.createElement("div");
    tagList.className = "tag-list";
    itemTags.slice(0, 3).forEach(tag => {
      const tagElement = document.createElement("span");
      tagElement.className = "tag";
      tagElement.textContent = tag;
      tagList.appendChild(tagElement);
    });
    main.appendChild(tagList);
  }
  const star = document.createElement("button");
  star.type = "button";
  star.className = "star-button";
  const isFavorite = favoriteUrls.has(stripQuery(item.url));
  star.classList.toggle("favorite", isFavorite);
  star.textContent = isFavorite ? "★" : "☆";
  star.title = isFavorite ? "Favorito" : "Não é favorito";
  star.setAttribute("aria-label", isFavorite ? "Marcado como favorito" : "Adicionar aos favoritos");
  star.addEventListener("click", event => {
    event.preventDefault();
    event.stopPropagation();
    if (!isFavorite) openFavoriteModal(item.url, item.title);
  });
  const badge = document.createElement("span");
  badge.className = `source-badge${item.source === "history" ? " history" : ""}`;
  badge.textContent = item.source === "history" ? "Histórico" : "Favorito";
  const more = document.createElement("button");
  more.type = "button";
  more.className = "more-button";
  more.textContent = "⋮";
  more.title = "Mais opções";
  more.setAttribute("aria-label", `Mais opções para ${item.title || item.url}`);
  more.addEventListener("click", event => openResultActions(event, item));
  const actions = document.createElement("div");
  actions.className = "result-actions";
  link.append(icon, main);
  actions.append(star, badge, more);
  row.append(link, actions);
  return row;
}

function renderGroupedResults(target, entries, favoriteUrls, emptyMessage) {
  target.replaceChildren();
  if (!entries.length) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = emptyMessage;
    target.appendChild(empty);
    return;
  }
  const groups = new Map();
  entries.forEach(entry => {
    const domain = getHostname(entry.item.url);
    if (!groups.has(domain)) groups.set(domain, []);
    groups.get(domain).push(entry);
  });
  const selectedItem = renderedResults[selectedIndex];
  if (selectedItem) expandedDomains.add(getHostname(selectedItem.url));
  groups.forEach((groupEntries, domain) => {
    const group = document.createElement("section");
    group.className = "domain-group";
    const heading = document.createElement("h3");
    heading.className = "domain-heading";
    heading.textContent = `${domain} (${groupEntries.length})`;
    group.appendChild(heading);
    groupEntries.slice(0, 2).forEach(({ item, index }) => {
      group.appendChild(createResultCard(item, index, favoriteUrls));
    });
    if (groupEntries.length > 2) {
      const expanded = expandedDomains.has(domain);
      const extra = document.createElement("div");
      extra.className = `domain-extra${expanded ? "" : " collapsed"}`;
      groupEntries.slice(2).forEach(({ item, index }) => {
        extra.appendChild(createResultCard(item, index, favoriteUrls));
      });
      group.appendChild(extra);
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "domain-toggle";
      toggle.setAttribute("aria-expanded", String(expanded));
      toggle.textContent = expanded ? "Mostrar menos" : `Ver ${groupEntries.length - 2} mais`;
      toggle.addEventListener("click", () => {
        if (expandedDomains.has(domain)) expandedDomains.delete(domain);
        else expandedDomains.add(domain);
        renderResults();
      });
      group.appendChild(toggle);
    }
    target.appendChild(group);
  });
}

function renderResults() {
  const query = searchInput.value.trim();
  const favoriteItems = favorites.map(item => ({ ...item, source: "favorites" }));
  const historyItems = history.map(item => ({ ...item, source: "history" }));
  const favoriteMatches = findMatches(favoriteItems, query).slice(0, 60);
  const historyMatches = findMatches(historyItems, query).slice(0, 60);
  const splitSources = activeSource === "todos" && window.innerWidth >= 1000;
  const recentPanel = document.querySelector("#recent-panel");
  const workspace = document.querySelector(".workspace-grid");
  const favoriteUrls = new Set(favorites.map(favorite => stripQuery(favorite.url)));

  workspace.classList.toggle("split-sources", splitSources);
  recentPanel.classList.toggle("hidden", !splitSources);
  if (splitSources) {
    renderedResults = [...favoriteMatches, ...historyMatches];
    renderGroupedResults(
      resultsList,
      favoriteMatches.map((item, index) => ({ item, index })),
      favoriteUrls,
      "Não foram encontrados favoritos."
    );
    renderGroupedResults(
      recentList,
      historyMatches.map((item, index) => ({ item, index: favoriteMatches.length + index })),
      favoriteUrls,
      "Não foram encontrados itens no histórico."
    );
    document.querySelector("#results-heading").textContent = `Favoritos (${favoriteMatches.length})`;
    document.querySelector("#recent-heading").textContent = `Histórico (${historyMatches.length})`;
  } else {
    const combined = [...favoriteItems, ...historyItems];
    renderedResults = findMatches(combined, query).slice(0, 60);
    renderGroupedResults(
      resultsList,
      renderedResults.map((item, index) => ({ item, index })),
      favoriteUrls,
      query ? "Não foram encontrados resultados." : "A carregar favoritos e histórico…"
    );
    document.querySelector("#results-heading").textContent = `Resultados (${renderedResults.length})`;
  }
  status.textContent = query ? `Pesquisa: "${query}"` : `${favorites.length} favoritos e ${history.length} entradas carregados.`;
}

async function loadStorage() {
  if (typeof chrome === "undefined" || !chrome.storage) return;
  const stored = await chrome.storage.local.get([STORAGE_DESCRIPTIONS, STORAGE_TAGS, STORAGE_COLLECTIONS]);
  descriptions = stored[STORAGE_DESCRIPTIONS] || {};
  tagsByUrl = stored[STORAGE_TAGS] || {};
  collections = stored[STORAGE_COLLECTIONS] || [];
}

async function loadMissingDescriptions(items) {
  if (typeof fetch === "undefined") return;
  const now = Date.now();
  const pending = [...new Set(items.map(item => item.url))]
    .filter(url => {
      const entry = descriptions[url] || descriptions[stripQuery(url)];
      const iconStale = !entry?.iconChecked || now - entry.iconChecked > ICON_RETRY_AFTER_MS;
      return !entry?.text || (!entry?.icon && iconStale);
    })
    .slice(0, 24);
  await Promise.all(pending.map(async url => {
    try {
      const response = await fetch(url, { credentials: "include" });
      if (!response.ok || !/html/i.test(response.headers.get("content-type") || "")) return;
      const html = await response.text();
      const doc = new DOMParser().parseFromString(html.slice(0, 300000), "text/html");
      const description = doc.querySelector('meta[name="description" i], meta[property="og:description" i]')
        ?.getAttribute("content")?.replace(/\s+/g, " ").trim();
      const iconHref = doc.querySelector('link[rel*="icon" i], link[rel*="apple-touch-icon" i]')?.getAttribute("href");
      let icon = "";
      if (iconHref) {
        try { icon = new URL(iconHref, url).href; } catch { icon = ""; }
      }
      const previous = descriptions[url] || {};
      descriptions[url] = {
        ...previous,
        text: description || previous.text || "",
        icon: icon || previous.icon || "",
        iconChecked: Date.now(),
        checked: Date.now()
      };
    } catch (error) {
      console.debug("Descrição não disponível para", url, error);
    }
  }));
  if (pending.length && typeof chrome !== "undefined" && chrome.storage) {
    await chrome.storage.local.set({ [STORAGE_DESCRIPTIONS]: descriptions });
  }
  renderResults();
}

async function saveStorage() {
  if (typeof chrome === "undefined" || !chrome.storage) return;
  await chrome.storage.local.set({
    [STORAGE_TAGS]: tagsByUrl,
    [STORAGE_COLLECTIONS]: collections
  });
}

async function loadBrowserData() {
  await loadStorage();
  try {
    if (typeof chrome === "undefined" || !chrome.bookmarks || !chrome.history) {
      status.textContent = "Abra esta página através da extensão Edge para consultar os seus dados.";
      renderResults();
      return;
    }
    const tree = await chrome.bookmarks.getTree();
    favorites = flattenFavorites(tree).filter(item => /^https?:/i.test(item.url));
    const bookmarkBar = findBookmarkBar(tree);
    const shortcutsFolder = bookmarkBar
      ? (bookmarkBar.children || []).find(child => !child.url && child.title === "favorites-search")
      : null;
    renderQuickItems();
    renderQuickFromShortcuts(shortcutsFolder?.children || []);
    const browserHistory = await chrome.history.search({ text: "", maxResults: 500, startTime: 0 });
    history = browserHistory.filter(item => item.url).map(item => ({
      title: item.title || item.url,
      url: item.url,
      lastVisitTime: item.lastVisitTime,
      visitCount: item.visitCount || 0,
      source: "history"
    }));
    renderCollections();
    renderResults();
    loadMissingDescriptions([...favorites, ...history]);
  } catch (error) {
    status.textContent = "Não foi possível consultar os dados do Edge.";
    console.error(error);
  }
}

function renderQuickFromShortcuts(items) {
  const shortcuts = (items || []).filter(item => item.url).slice(0, 19);
  if (!shortcuts.length) return renderQuickItems();
  quickGrid.replaceChildren();
  shortcuts.forEach(item => {
    const link = document.createElement("a");
    link.className = "quick-item";
    link.href = item.url;
    link.target = "_blank";
    link.rel = "noopener";
    const icon = createFaviconElement(item.url, "quick-icon");
    const title = document.createElement("span");
    title.className = "quick-title";
    title.textContent = item.title || getHostname(item.url);
    link.append(icon, title);
    quickGrid.appendChild(link);
  });
}

function setView(view) {
  activeView = view;
  document.querySelectorAll(".nav-button[data-view]").forEach(button => {
    button.classList.toggle("active", button.dataset.view === view);
  });
  const collectionsSection = document.querySelector("#collections-section");
  const workspaceSection = document.querySelector("#workspace-section");
  const quickSection = document.querySelector("#quick-section");
  if (view === "colecoes") {
    collectionsSection.classList.remove("hidden");
    workspaceSection.classList.add("hidden");
    quickSection.classList.add("hidden");
    document.querySelector("#greeting").textContent = "Coleções";
    renderCollections();
  } else {
    collectionsSection.classList.add("hidden");
    workspaceSection.classList.remove("hidden");
    quickSection.classList.remove("hidden");
    setGreeting();
    activeSource = view === "todos" ? "todos" : view;
    document.querySelectorAll(".filter-button").forEach(button => {
      button.classList.toggle("active", button.dataset.source === activeSource);
    });
    renderResults();
  }
}

function setGreeting() {
  const heading = document.querySelector("#greeting");
  heading.replaceChildren(
    "Encontra o ",
    Object.assign(document.createElement("span"), { className: "accent", textContent: "link" }),
    " certo."
  );
}

function renderCollections() {
  const grid = document.querySelector("#collections-grid");
  grid.replaceChildren();
  if (!collections.length) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = "Ainda não existem coleções.";
    grid.appendChild(empty);
    return;
  }
  collections.forEach(collection => {
    const card = document.createElement("article");
    card.className = "collection-card";
    const title = document.createElement("h3");
    title.textContent = collection.name;
    const count = document.createElement("div");
    count.className = "collection-count";
    count.textContent = `${collection.urls.length} link${collection.urls.length === 1 ? "" : "s"}`;
    const preview = document.createElement("div");
    preview.className = "collection-preview";
    collection.urls.slice(0, 3).forEach(url => {
      const item = [...favorites, ...history].find(link => stripQuery(link.url) === stripQuery(url));
      const line = document.createElement("span");
      line.textContent = item?.title || getHostname(url);
      preview.appendChild(line);
    });
    const actions = document.createElement("div");
    actions.className = "collection-actions";
    const edit = document.createElement("button");
    edit.type = "button";
    edit.textContent = "Editar";
    edit.addEventListener("click", () => openCollectionModal(collection));
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "Eliminar";
    remove.addEventListener("click", () => {
      collections = collections.filter(item => item.id !== collection.id);
      saveStorage();
      renderCollections();
    });
    actions.append(edit, remove);
    card.append(title, count, preview, actions);
    grid.appendChild(card);
  });
}

function openFavoriteModal(url = "", name = "") {
  editingFavorite = null;
  document.querySelector("#favorite-modal-title").textContent = "Adicionar favorito";
  document.querySelector("#favorite-confirm").textContent = "Adicionar";
  favoriteError.textContent = "";
  favoriteNameInput.value = name;
  favoriteUrlInput.value = url;
  const key = stripQuery(url);
  favoriteTagsInput.value = (tagsByUrl[key] || []).join(", ");
  renderTagSuggestions(url);
  favoriteModal.classList.remove("hidden");
  favoriteNameInput.focus();
}

function closeFavoriteModal() {
  favoriteModal.classList.add("hidden");
  editingFavorite = null;
}

function renderTagSuggestions(url) {
  const container = document.querySelector("#tag-suggestions");
  container.replaceChildren();
  suggestedTags(url).forEach(tag => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "tag-suggestion";
    button.textContent = `+ ${tag}`;
    button.addEventListener("click", () => {
      const tags = favoriteTagsInput.value.split(",").map(value => value.trim()).filter(Boolean);
      if (!tags.some(value => normalize(value) === normalize(tag))) {
        tags.push(tag);
        favoriteTagsInput.value = tags.join(", ");
      }
    });
    container.appendChild(button);
  });
}

async function addFavorite(rawUrl, name, tagValues) {
  const url = new URL(rawUrl);
  if (!/^https?:$/.test(url.protocol)) throw new Error("O link deve começar por http:// ou https://.");
  if (typeof chrome === "undefined" || !chrome.bookmarks) throw new Error("A página precisa de ser aberta através da extensão Edge.");
  const duplicate = await chrome.bookmarks.search({ url: url.href });
  if (duplicate.length) throw new Error("Este link já existe nos favoritos.");
  const tree = await chrome.bookmarks.getTree();
  const bar = findBookmarkBar(tree);
  if (!bar) throw new Error("Barra de favoritos não encontrada.");
  const organized = findFolderByTitle(bar, "Organizados") || await chrome.bookmarks.create({ parentId: bar.id, title: "Organizados" });
  const hostname = baseDomain(url.hostname);
  const domainFolder = findFolderByTitle(organized, hostname) || await chrome.bookmarks.create({ parentId: organized.id, title: hostname });
  await chrome.bookmarks.create({ parentId: domainFolder.id, title: name || url.hostname, url: url.href });
  tagsByUrl[stripQuery(url.href)] = tagValues;
  await saveStorage();
  await loadBrowserData();
}

function baseDomain(hostname) {
  const parts = hostname.replace(/^www\./, "").split(".");
  if (parts.length <= 2) return parts.join(".");
  return parts.slice(-2).join(".");
}

function openCollectionModal(collection = null) {
  editingCollection = collection;
  document.querySelector("#collection-modal-title").textContent = collection ? "Editar coleção" : "Criar coleção";
  document.querySelector("#collection-name").value = collection?.name || "";
  document.querySelector("#collection-links").value = collection?.urls.join(", ") || "";
  document.querySelector("#collection-error").textContent = "";
  document.querySelector("#collection-modal").classList.remove("hidden");
  document.querySelector("#collection-name").focus();
}

function closeCollectionModal() {
  document.querySelector("#collection-modal").classList.add("hidden");
  editingCollection = null;
}

function debounceRender() {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(renderResults, 80);
}

document.querySelector("#search-form").addEventListener("submit", event => {
  event.preventDefault();
  renderResults();
});
searchInput.addEventListener("input", debounceRender);
window.addEventListener("resize", debounceRender);
searchInput.addEventListener("keydown", event => {
  if (event.altKey && event.key === "Enter" && searchInput.value.trim()) {
    event.preventDefault();
    window.open(`https://www.google.pt/search?q=${encodeURIComponent(searchInput.value.trim())}`, "_blank", "noopener");
    return;
  }
  if (event.key === "Escape") {
    searchInput.value = "";
    selectedIndex = -1;
    renderResults();
  }
  if (event.key === "ArrowDown") {
    event.preventDefault();
    selectedIndex = Math.min(renderedResults.length - 1, selectedIndex + 1);
    renderResults();
  }
  if (event.key === "ArrowUp") {
    event.preventDefault();
    selectedIndex = Math.max(0, selectedIndex - 1);
    renderResults();
  }
  if (event.key === "Enter" && selectedIndex >= 0) {
    event.preventDefault();
    const item = renderedResults[selectedIndex];
    if (item) event.ctrlKey ? window.open(item.url, "_blank", "noopener") : (window.location.href = item.url);
  } else if (event.key === "Enter" && searchInput.value.trim()) {
    event.preventDefault();
    const item = renderedResults[0];
    if (item) event.ctrlKey ? window.open(item.url, "_blank", "noopener") : (window.location.href = item.url);
  }
});
document.addEventListener("keydown", event => {
  if (event.ctrlKey && event.key.toLowerCase() === "k") {
    event.preventDefault();
    searchInput.focus();
    searchInput.select();
  }
});

document.querySelectorAll("[data-view]").forEach(button => {
  button.addEventListener("click", () => setView(button.dataset.view));
});
document.querySelectorAll(".filter-button").forEach(button => {
  button.addEventListener("click", () => {
    activeSource = button.dataset.source;
    document.querySelectorAll(".filter-button").forEach(item => item.classList.toggle("active", item === button));
    renderResults();
  });
});
document.querySelector("#quick-view-all").addEventListener("click", () => setView("favoritos"));
const addFavoriteButton = document.querySelector("#add-favorite");
if (addFavoriteButton) {
  addFavoriteButton.addEventListener("click", () => openFavoriteModal(searchInput.value.match(/^https?:\/\//i)?.[0] ? searchInput.value : ""));
}
document.querySelector("#favorite-cancel").addEventListener("click", closeFavoriteModal);
favoriteModal.addEventListener("click", event => { if (event.target === favoriteModal) closeFavoriteModal(); });
favoriteUrlInput.addEventListener("input", () => renderTagSuggestions(favoriteUrlInput.value));
favoriteForm.addEventListener("submit", async event => {
  event.preventDefault();
  try {
    const url = new URL(favoriteUrlInput.value.trim());
    const name = favoriteNameInput.value.trim();
    const tagValues = [...new Set(favoriteTagsInput.value.split(",").map(tag => tag.trim()).filter(Boolean))];
    if (editingFavorite) {
      await chrome.bookmarks.update(editingFavorite.id, { title: name, url: url.href });
      tagsByUrl[stripQuery(url.href)] = tagValues;
      await saveStorage();
      closeFavoriteModal();
      await loadBrowserData();
    } else {
      await addFavorite(url.href, name, tagValues);
      closeFavoriteModal();
    }
  } catch (error) {
    favoriteError.textContent = error instanceof TypeError ? "Introduza um link válido." : error.message;
  }
});

document.querySelector("#create-collection").addEventListener("click", () => openCollectionModal());
document.querySelector("#collection-cancel").addEventListener("click", closeCollectionModal);
document.querySelector("#collection-modal").addEventListener("click", event => {
  if (event.target === document.querySelector("#collection-modal")) closeCollectionModal();
});
document.querySelector("#collection-form").addEventListener("submit", async event => {
  event.preventDefault();
  const name = document.querySelector("#collection-name").value.trim();
  const urls = [...new Set(document.querySelector("#collection-links").value.split(",").map(value => value.trim()).filter(Boolean))];
  if (!name) {
    document.querySelector("#collection-error").textContent = "Introduza um nome.";
    return;
  }
  if (editingCollection) {
    editingCollection.name = name;
    editingCollection.urls = urls;
  } else {
    collections.push({ id: `collection-${Date.now()}`, name, urls });
  }
  await saveStorage();
  closeCollectionModal();
  renderCollections();
});

document.querySelector("#edit-result").addEventListener("click", () => {
  if (!selectedContextFavorite) return;
  editingFavorite = selectedContextFavorite;
  document.querySelector("#favorite-modal-title").textContent = "Editar favorito";
  document.querySelector("#favorite-confirm").textContent = "Guardar";
  favoriteNameInput.value = selectedContextFavorite.title || "";
  favoriteUrlInput.value = selectedContextFavorite.url;
  favoriteTagsInput.value = (tagsFor(selectedContextFavorite)).join(", ");
  renderTagSuggestions(selectedContextFavorite.url);
  favoriteError.textContent = "";
  favoriteModal.classList.remove("hidden");
  contextMenu.classList.add("hidden");
});
document.querySelector("#save-result").addEventListener("click", async () => {
  if (!selectedContextItem) return;
  try {
    await addFavorite(selectedContextItem.url, selectedContextItem.title, tagsFor(selectedContextItem));
    contextMenu.classList.add("hidden");
  } catch (error) {
    status.textContent = error.message || "Não foi possível adicionar o favorito.";
    console.error(error);
  }
});
document.querySelector("#remove-result").addEventListener("click", async () => {
  if (!selectedContextFavorite || typeof chrome === "undefined" || !chrome.bookmarks) return;
  try {
    await chrome.bookmarks.remove(selectedContextFavorite.id);
    contextMenu.classList.add("hidden");
    await loadBrowserData();
  } catch (error) {
    status.textContent = "Não foi possível eliminar o favorito.";
    console.error(error);
  }
});
document.addEventListener("click", event => {
  if (!contextMenu.contains(event.target)) contextMenu.classList.add("hidden");
});

document.querySelector("#settings-button").addEventListener("click", () => document.querySelector("#settings-modal").classList.remove("hidden"));
document.querySelector("#settings-close").addEventListener("click", () => document.querySelector("#settings-modal").classList.add("hidden"));
document.querySelector("#settings-modal").addEventListener("click", event => {
  if (event.target === document.querySelector("#settings-modal")) document.querySelector("#settings-modal").classList.add("hidden");
});

document.querySelector("#shortcut-cancel").addEventListener("click", () => document.querySelector("#shortcut-modal").classList.add("hidden"));
document.querySelector("#shortcut-form").addEventListener("submit", async event => {
  event.preventDefault();
  const error = document.querySelector("#shortcut-error");
  try {
    const url = new URL(document.querySelector("#shortcut-url").value.trim());
    if (!/^https?:$/.test(url.protocol)) throw new Error("O link deve começar por http:// ou https://.");
    const tree = await chrome.bookmarks.getTree();
    const bar = findBookmarkBar(tree);
    if (!bar) throw new Error("Barra de favoritos não encontrada.");
    const folder = findFolderByTitle(bar, "favorites-search") || await chrome.bookmarks.create({ parentId: bar.id, title: "favorites-search" });
    await chrome.bookmarks.create({ parentId: folder.id, title: url.hostname, url: url.href });
    document.querySelector("#shortcut-modal").classList.add("hidden");
    await loadBrowserData();
  } catch (caught) {
    error.textContent = caught.message || "Não foi possível adicionar o atalho.";
  }
});

function setupBookmarkListeners() {
  if (typeof chrome === "undefined" || !chrome.bookmarks) return;
  ["onCreated", "onRemoved", "onChanged", "onMoved"].forEach(eventName => {
    chrome.bookmarks[eventName]?.addListener(loadBrowserData);
  });
}

setGreeting();
loadBrowserData();
setupBookmarkListeners();
searchInput.focus();

try {
  if (localStorage.getItem("favoritesSearchTheme") === "dark") {
    document.documentElement.style.background = "#000000";
  }
} catch {}

(async () => {
  const targetUrl = chrome.runtime.getURL("index.html");
  try {
    const current = await chrome.tabs.getCurrent();
    if (current) {
      await chrome.tabs.create({
        url: targetUrl,
        windowId: current.windowId,
        index: current.index,
        active: true
      });
      await chrome.tabs.remove(current.id);
      return;
    }
  } catch (error) {
    console.error(error);
  }
  window.location.replace(targetUrl);
})();

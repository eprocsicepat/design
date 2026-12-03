(() => {
  const frame = document.getElementById("timelinePage");

  document.documentElement.dataset.portalView = "timeline";
  let theme = "light";
  try {
    theme = parent.document.documentElement.dataset.theme === "dark" ? "dark" : "light";
  } catch {}
  document.documentElement.style.colorScheme = theme;
  document.title = "Update";

  window.addEventListener("message", event => {
    if (event.source === parent && event.data?.type === "portal-theme") {
      document.documentElement.style.colorScheme = event.data.theme === "dark" ? "dark" : "light";
      frame.contentWindow?.postMessage(event.data, window.origin);
    }
  });
})();

(() => {
  let preference = "system";
  try {
    preference =
      globalThis.localStorage.getItem("family-plan-theme") || "system";
  } catch {
    // A browser may block access to local storage.
  }
  const dark =
    preference === "dark" ||
    (preference !== "light" &&
      globalThis.matchMedia("(prefers-color-scheme: dark)").matches);
  globalThis.document.documentElement.classList.toggle("dark", dark);
  globalThis.document.documentElement.style.colorScheme = dark
    ? "dark"
    : "light";
})();

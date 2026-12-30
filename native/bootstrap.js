// Local installer for the version-pinned Lichtblick Web 1.32.1 host.
// The public .foxe goes through IdbExtensionLoader's own decompression and activation.
(async () => {
  "use strict";
  // Keep the file name supplied by Lichtblick when the active source changes.
  const title = document.querySelector('title');
  if (title) new MutationObserver(() => {
    if (!document.title.startsWith('POLAR · ')) document.title = 'POLAR · ' + document.title;
  }).observe(title, { childList: true, characterData: true, subtree: true });
  const setup = await fetch("go2w.json").then(response => response.json());
  const { info, sha256, entry } = setup;
  const panel = info.qualifiedName + ".POLAR!go2w";
  globalThis.LICHTBLICK_SUITE_DEFAULT_LAYOUT = {
    configById: { [panel]: {} },
    layout: panel,
    globalVariables: {},
    userNodes: {},
    playbackConfig: { speed: 1 },
  };

  const url = new URL(location.href);
  if (!url.search && !url.hash) {
    url.searchParams.set("ds", "remote-file");
    url.searchParams.set("ds.url", new URL("./Go2W-demo.mcap", url).href);
    url.searchParams.set("openIn", "web");
    history.replaceState(history.state, "", url.href);
  }
  // The host persists user changes here using Zustand. Only set a first-run default.
  if (localStorage.getItem("fox.workspace") === null) {
    localStorage.setItem("fox.workspace", JSON.stringify({
      version: 1, state: { sidebars: { left: { open: false } } },
    }));
  }

  for (const [k, v] of Object.entries({
    colorScheme: "dark",
    "ui.open-dialog-startup": false,
    "telemetry.telemetryEnabled": false,
    "telemetry.crashReportingEnabled": false,
    "updates.enabled": false,
  })) {
    const key = "studio.app-configuration." + k;
    if (localStorage.getItem(key) === null) localStorage.setItem(key, JSON.stringify(v));
  }

  const response = await fetch("go2w-survey.foxe");
  if (!response.ok) throw Error("无法读取 go2w-survey.foxe");
  const content = new Uint8Array(await response.arrayBuffer());
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", content));
  const hex = Array.from(hash, b => b.toString(16).padStart(2, "0")).join("");
  if (hex !== sha256) throw Error("扩展包校验失败，请重新解压整个发行包。");

  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open("lichtblick-extensions-local", 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore("metadata", { keyPath: "id" });
      req.result.createObjectStore("extensions", { keyPath: "info.id" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(["metadata", "extensions"], "readwrite");
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error || Error("浏览器拒绝写入扩展。"));
      const metadata = tx.objectStore("metadata");
      const read = metadata.get(info.id);
      read.onsuccess = () => {
        // Only refresh extensions managed by this package. Preserve manual installs.
        const previous = read.result;
        if (previous && (!previous.go2wBundle || previous.go2wBundle === sha256)) return;
        const managed = { ...info, size: content.length, go2wBundle: sha256 };
        metadata.put(managed);
        tx.objectStore("extensions").put({ info: managed, content });
      };
    });
  } finally {
    db.close();
  }
  const script = document.createElement("script");
  script.src = entry;
  document.head.append(script);
})().catch(error => {
  const root = document.getElementById("root");
  root.textContent = "POLAR 扩展加载失败。请确认已解压全部文件，浏览器允许本地存储。 " + error.message;
  root.style.cssText = "padding: 24px; font: 15px system-ui; color: #d2e8ff; background: #101b29";
});

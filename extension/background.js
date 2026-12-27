const DEFAULT_API_BASE = "http://127.0.0.1:3456";

async function resolveApiBase() {
  try {
    const res = await fetch(chrome.runtime.getURL("local.json"));
    if (res.ok) {
      const cfg = await res.json();
      if (typeof cfg?.apiBase === "string" && cfg.apiBase.trim()) {
        return cfg.apiBase.trim().replace(/\/+$/, "");
      }
    }
  } catch {
    // Optional local.json not present; fall back to local UI
  }
  return DEFAULT_API_BASE;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== "MRW_CAPTURE") return;

  resolveApiBase()
    .then((base) =>
      fetch(`${base}/api/zillow-capture`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(msg.payload),
      })
    )
    .then((r) => r.json())
    .then((data) => sendResponse({ ok: true, data }))
    .catch((err) => sendResponse({ ok: false, error: String(err) }));

  return true;
});

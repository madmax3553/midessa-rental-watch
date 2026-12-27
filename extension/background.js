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
    .then(async (base) => {
      const endpoint = `${base}/api/zillow-capture`;
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(msg.payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        console.warn(`[MRW] Capture failed (${res.status}) at ${endpoint}:`, data);
        sendResponse({ ok: false, endpoint, status: res.status, data });
        return;
      }
      console.log(`[MRW] Capture -> ${endpoint}:`, data);
      sendResponse({ ok: true, endpoint, data });
    })
    .catch((err) => {
      console.warn("[MRW] Capture network error:", err);
      sendResponse({ ok: false, error: String(err) });
    });

  return true;
});

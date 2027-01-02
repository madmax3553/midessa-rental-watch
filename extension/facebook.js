(() => {
  const MAX_PHOTOS = 30;
  const BTN_ID = "mrw-fb-sync-btn";

  function isExtensionAlive() {
    try {
      return Boolean(chrome?.runtime?.id);
    } catch {
      return false;
    }
  }

  function extractItemId(href) {
    const m = String(href || "").match(/\/marketplace\/item\/(\d+)/);
    return m ? m[1] : null;
  }

  function parsePrice(text) {
    const m = String(text || "").match(/\$\s*([0-9][0-9,]{2,6})/);
    if (!m) return null;
    const n = Number(m[1].replace(/,/g, ""));
    if (!Number.isFinite(n) || n < 350 || n > 15000) return null;
    return n;
  }

  function parseBedsBathsSqft(text) {
    const s = String(text || "");
    const bedMatch = s.match(/(\d+(?:\.\d+)?)\s*(?:bed(?:room)?s?|bd|br)\b/i);
    const bathMatch = s.match(/(\d+(?:\.\d+)?)\s*(?:bath(?:room)?s?|ba)\b/i);
    const sqftMatch = s.match(/([0-9][0-9,]{2,5})\s*(?:sq\.?\s*ft\.?|sqft|square\s*feet)\b/i);
    return {
      bedrooms: bedMatch ? Number(bedMatch[1]) : null,
      bathrooms: bathMatch ? Number(bathMatch[1]) : null,
      squareFootage: sqftMatch ? Number(sqftMatch[1].replace(/,/g, "")) : null,
    };
  }

  function parseCityStateZip(text) {
    const s = String(text || "");
    const zipMatch = s.match(/\b(79\d{3})\b/);
    const cityState = s.match(/\b([A-Za-z][A-Za-z\s]{1,24}),\s*(TX|Texas)\b/i);
    return {
      city: cityState ? cityState[1].trim() : "",
      state: "TX",
      zipCode: zipMatch ? zipMatch[1] : "",
    };
  }

  function collectFeedCards() {
    const byId = new Map();
    const links = document.querySelectorAll('a[href*="/marketplace/item/"]');

    for (const a of links) {
      const href = a.getAttribute("href") || "";
      const itemId = extractItemId(href);
      if (!itemId || byId.has(itemId)) continue;

      const rawText = (a.innerText || a.textContent || "").trim();
      const lines = rawText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);

      const price = parsePrice(rawText);
      if (!price) continue;

      const imgEl = a.querySelector("img");
      const imgSrc = imgEl?.currentSrc || imgEl?.src || "";
      const images = /^https?:\/\//i.test(imgSrc) ? [imgSrc] : [];

      // Heuristic: line with price, line with title/address, line with city/state
      const nonPriceLines = lines.filter((l) => !/^\$\s*[0-9,]+(?:\s*\/\s*mo(?:nth)?)?$/i.test(l));
      const locationLine =
        nonPriceLines.find((l) => /,\s*TX\b/i.test(l) || /\b(Midland|Odessa|Gardendale|Greenwood|Stanton)\b/i.test(l)) || "";
      const titleLine =
        nonPriceLines.find((l) => l !== locationLine) || nonPriceLines[0] || `FB Rental #${itemId}`;

      const specs = parseBedsBathsSqft(rawText);
      const loc = parseCityStateZip(locationLine || rawText);

      byId.set(itemId, {
        itemId,
        url: `https://www.facebook.com/marketplace/item/${itemId}/`,
        title: titleLine.slice(0, 180),
        location: locationLine.slice(0, 120),
        city: loc.city,
        state: loc.state,
        zipCode: loc.zipCode,
        price,
        bedrooms: specs.bedrooms,
        bathrooms: specs.bathrooms,
        squareFootage: specs.squareFootage,
        images,
      });
    }

    return Array.from(byId.values());
  }

  function extractPhotosFromScripts(itemId) {
    const seen = new Set();
    const urls = [];
    const add = (raw) => {
      if (typeof raw !== "string" || !/^https?:\/\//i.test(raw)) return;
      if (!raw.includes("fbcdn.net") && !raw.includes("scontent")) return;
      const key = raw.split("?")[0];
      if (seen.has(key)) return;
      seen.add(key);
      urls.push(raw);
    };

    const walk = (node) => {
      if (!node || typeof node !== "object" || urls.length >= MAX_PHOTOS) return;
      if (Array.isArray(node)) {
        for (const item of node) walk(item);
        return;
      }
      if (Array.isArray(node.listing_photos)) {
        for (const p of node.listing_photos) {
          add(p?.image?.uri || p?.uri);
          if (urls.length >= MAX_PHOTOS) return;
        }
      }
      for (const val of Object.values(node)) {
        if (val && typeof val === "object") walk(val);
        if (urls.length >= MAX_PHOTOS) return;
      }
    };

    for (const s of document.querySelectorAll('script[type="application/json"]')) {
      const txt = s.textContent || "";
      if (!txt.includes(itemId) || !txt.includes("listing_photos")) continue;
      try {
        walk(JSON.parse(txt));
      } catch {
        // Ignore non-JSON script blocks
      }
      if (urls.length >= MAX_PHOTOS) break;
    }
    return urls;
  }

  function extractLatLonFromScripts(itemId) {
    const scripts = document.querySelectorAll('script[type="application/json"]');
    for (const s of scripts) {
      const txt = s.textContent || "";
      if (!txt.includes(itemId)) continue;
      const latM = txt.match(/"latitude"\s*:\s*(-?\d+\.\d+)/);
      const lonM = txt.match(/"longitude"\s*:\s*(-?\d+\.\d+)/);
      if (latM && lonM) {
        const lat = Number(latM[1]);
        const lon = Number(lonM[1]);
        if (lat > 25 && lat < 37 && lon > -107 && lon < -93) {
          return { latitude: lat, longitude: lon };
        }
      }
    }
    return { latitude: null, longitude: null };
  }

  function extractCurrentItemPage() {
    const itemId = extractItemId(location.pathname);
    if (!itemId) return null;

    const main = document.querySelector('[role="main"]') || document.body;
    const text = (main.innerText || "").trim();
    const lines = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    const h1 = main.querySelector("h1")?.textContent?.trim() || "";
    const price = parsePrice(text);
    const specs = parseBedsBathsSqft(text);
    const locationLine =
      lines.find((l) => /,\s*TX\b/i.test(l) || /\b(Midland|Odessa|Gardendale|Greenwood|Stanton)\b/i.test(l)) || "";
    const loc = parseCityStateZip(locationLine || text);

    // Description: grab longest meaningful paragraph after "Details" or "Description"
    let description = "";
    const descIdx = lines.findIndex((l) => /^(Details|Seller's description|Description)$/i.test(l));
    if (descIdx !== -1) {
      description = lines
        .slice(descIdx + 1, descIdx + 12)
        .filter((l) => !/^(See less|See more|Send seller a message|Message|Save|Share)$/i.test(l))
        .join("\n")
        .slice(0, 4000);
    }

    // Collect listing photos: full-res listing_photos from Relay JSON first, then DOM fallback
    const seen = new Set();
    const images = [];
    const pushImg = (src) => {
      if (!/^https?:\/\//i.test(src)) return;
      if (!src.includes("fbcdn.net") && !src.includes("scontent")) return;
      const key = src.split("?")[0];
      if (seen.has(key)) return;
      seen.add(key);
      images.push(src);
    };

    for (const u of extractPhotosFromScripts(itemId)) {
      pushImg(u);
      if (images.length >= MAX_PHOTOS) break;
    }

    for (const img of main.querySelectorAll("img")) {
      if (images.length >= MAX_PHOTOS) break;
      const src = img.currentSrc || img.src || "";
      const w = img.naturalWidth || img.width || 0;
      const h = img.naturalHeight || img.height || 0;
      if (w > 0 && h > 0 && Math.max(w, h) < 220) continue;
      pushImg(src);
    }

    const coords = extractLatLonFromScripts(itemId);

    return {
      itemId,
      url: `https://www.facebook.com/marketplace/item/${itemId}/`,
      title: (h1 || lines[0] || `FB Rental #${itemId}`).slice(0, 180),
      location: locationLine.slice(0, 120),
      city: loc.city,
      state: loc.state,
      zipCode: loc.zipCode,
      latitude: coords.latitude,
      longitude: coords.longitude,
      price,
      bedrooms: specs.bedrooms,
      bathrooms: specs.bathrooms,
      squareFootage: specs.squareFootage,
      description: description || null,
      images,
    };
  }

  function sendRuntimeMessage(message) {
    return new Promise((resolve) => {
      if (!isExtensionAlive()) {
        resolve({ ok: false, error: "Extension reloaded — refresh this tab." });
        return;
      }
      try {
        chrome.runtime.sendMessage(message, (resp) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
            return;
          }
          resolve(resp || { ok: false, error: "No response" });
        });
      } catch (err) {
        resolve({ ok: false, error: String(err) });
      }
    });
  }

  function findScrollableContainer() {
    const firstLink = document.querySelector('a[href*="/marketplace/item/"]');
    let el = firstLink?.parentElement || null;
    while (el && el !== document.body && el !== document.documentElement) {
      const style = window.getComputedStyle(el);
      const oy = style.overflowY;
      if ((oy === "auto" || oy === "scroll") && el.scrollHeight > el.clientHeight + 80) {
        return el;
      }
      el = el.parentElement;
    }
    return null;
  }

  async function runFeedSync(btn) {
    btn.disabled = true;
    const collected = new Map();
    const merge = () => {
      for (const item of collectFeedCards()) {
        if (!collected.has(item.itemId)) collected.set(item.itemId, item);
      }
    };

    merge();
    const scrollEl = findScrollableContainer();
    let stagnant = 0;
    const maxScrolls = 10;
    for (let i = 0; i < maxScrolls; i++) {
      btn.textContent = `Scanning feed... (${collected.size} found)`;
      const before = collected.size;
      if (scrollEl) {
        scrollEl.scrollBy({ top: Math.round(scrollEl.clientHeight * 0.9), behavior: "smooth" });
      } else {
        window.scrollBy({ top: Math.round(window.innerHeight * 0.9), behavior: "smooth" });
      }
      await new Promise((r) => setTimeout(r, 900));
      merge();
      if (collected.size === before) {
        stagnant++;
        if (stagnant >= 2) break;
      } else {
        stagnant = 0;
      }
    }

    const items = Array.from(collected.values());
    if (items.length === 0) {
      btn.textContent = "No rentals found on page";
      setTimeout(() => updateButton(), 2500);
      btn.disabled = false;
      return;
    }

    btn.textContent = `Syncing ${items.length} to Midessa...`;
    const resp = await sendRuntimeMessage({ type: "MRW_FB_BATCH", payload: { items } });
    if (resp?.ok) {
      const d = resp.data || {};
      const prunedTxt = d.pruned > 0 ? `, ${d.pruned} removed` : "";
      btn.textContent = `Synced ${d.processed ?? items.length} (${d.newCount ?? 0} new${prunedTxt})`;
      btn.style.background = "#166534";
    } else {
      btn.textContent = "Sync failed (check console)";
      console.warn("[MRW] FB batch sync failed:", resp);
      btn.style.background = "#991b1b";
    }
    setTimeout(() => {
      btn.disabled = false;
      updateButton();
    }, 3500);
  }

  async function runItemSave(btn) {
    btn.disabled = true;
    btn.textContent = "Saving to Midessa...";
    const item = extractCurrentItemPage();
    if (!item || !item.price) {
      btn.textContent = "Could not read price";
      setTimeout(() => {
        btn.disabled = false;
        updateButton();
      }, 2500);
      return;
    }

    const resp = await sendRuntimeMessage({ type: "MRW_FB_ITEM", payload: item });
    if (resp?.ok) {
      btn.textContent = `Saved (${resp.data?.photosSaved ?? 0} photos)`;
      btn.style.background = "#166534";
    } else {
      btn.textContent = "Save failed";
      console.warn("[MRW] FB item save failed:", resp);
      btn.style.background = "#991b1b";
    }
    setTimeout(() => {
      btn.disabled = false;
      updateButton();
    }, 3000);
  }

  function ensureButton() {
    let btn = document.getElementById(BTN_ID);
    if (btn) return btn;
    btn = document.createElement("button");
    btn.id = BTN_ID;
    btn.type = "button";
    Object.assign(btn.style, {
      position: "fixed",
      right: "20px",
      bottom: "78px",
      zIndex: "2147483647",
      padding: "10px 15px",
      borderRadius: "999px",
      border: "1px solid rgba(255,255,255,0.22)",
      background: "#1d4ed8",
      color: "#ffffff",
      fontFamily: "system-ui, -apple-system, sans-serif",
      fontSize: "13px",
      fontWeight: "700",
      cursor: "pointer",
      boxShadow: "0 8px 24px rgba(0,0,0,0.35)",
    });
    btn.addEventListener("click", () => {
      if (extractItemId(location.pathname)) {
        runItemSave(btn);
      } else {
        runFeedSync(btn);
      }
    });
    document.body.appendChild(btn);
    return btn;
  }

  function updateButton() {
    if (!location.pathname.startsWith("/marketplace")) {
      document.getElementById(BTN_ID)?.remove();
      return;
    }
    const btn = ensureButton();
    btn.style.background = "#1d4ed8";
    if (extractItemId(location.pathname)) {
      btn.textContent = "+ Save to Midessa";
    } else {
      btn.textContent = "Sync Rentals to Midessa";
    }
  }

  updateButton();
  let lastPath = location.pathname;
  const navTimer = setInterval(() => {
    if (!isExtensionAlive()) {
      clearInterval(navTimer);
      return;
    }
    if (location.pathname !== lastPath) {
      lastPath = location.pathname;
      updateButton();
    } else if (location.pathname.startsWith("/marketplace") && !document.getElementById(BTN_ID)) {
      updateButton();
    }
  }, 1000);
})();

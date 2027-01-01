(() => {
  const MAX_PHOTOS = 8;

  const GALLERY_SELECTORS = [
    '[data-testid="hollywood-gallery-images-tile-list"]',
    '[data-testid="hdp-hero-image-container"]',
    '[data-testid="media-stream"]',
    '[data-testid="photo-tile-grid"]',
    '[data-testid="gallery-modal"]',
    '[data-testid="hdp-photo-gallery"]',
    'button[data-testid="gallery-see-all-photos-button"]',
  ];

  const EXCLUDED_ANCESTOR_SELECTOR = [
    "article",
    '[data-testid*="similar"]',
    '[data-testid*="nearby"]',
    '[data-testid*="home-card"]',
    '[data-testid*="property-card"]',
    '[id*="similar"]',
    '[id*="nearby"]',
    'aside',
    'footer',
  ].join(",");

  function extractZpidFromUrl() {
    const m = location.pathname.match(/\/(\d+)_zpid/);
    return m ? Number(m[1]) : null;
  }

  function extractAddress(allowStaleMeta = true) {
    const h1 = document.querySelector("h1");
    if (h1?.textContent?.trim()) return h1.textContent.trim();
    if (!allowStaleMeta) return "";
    const ogTitle = document.querySelector('meta[property="og:title"]')?.getAttribute("content");
    return ogTitle ? ogTitle.split("|")[0].trim() : "";
  }

  function upgradePhotoUrl(url) {
    return url.replace(/-p_[a-z]\.(jpg|webp)$/i, "-cc_ft_960.jpg");
  }

  function makeCollector() {
    const seen = new Set();
    const urls = [];

    const add = (raw) => {
      if (!raw || typeof raw !== "string") return;
      if (!raw.includes("photos.zillowstatic.com/fp/")) return;
      const clean = upgradePhotoUrl(raw.split("?")[0]);
      const hashMatch = clean.match(/\/fp\/([a-f0-9]+)-/i);
      const dedupeKey = hashMatch ? hashMatch[1] : clean;
      if (seen.has(dedupeKey)) return;
      seen.add(dedupeKey);
      urls.push(clean);
    };

    return { add, urls };
  }

  function pickBestPhotoUrl(photoObj) {
    if (!photoObj || typeof photoObj !== "object") return null;
    if (typeof photoObj.url === "string") return photoObj.url;

    const mixed = photoObj.mixedSources;
    if (mixed && typeof mixed === "object") {
      const list = Array.isArray(mixed.jpeg) && mixed.jpeg.length
        ? mixed.jpeg
        : Array.isArray(mixed.webp)
          ? mixed.webp
          : [];
      if (list.length > 0) {
        // Pick a crisp ~960px variant or the largest available <= 1536px
        const sorted = [...list].sort((a, b) => (a.width || 0) - (b.width || 0));
        const preferred = sorted.find((s) => (s.width || 0) >= 768) || sorted[sorted.length - 1];
        if (preferred?.url) return preferred.url;
      }
    }
    return null;
  }

  function findPropertyInNextData(targetZpid) {
    const script = document.getElementById("__NEXT_DATA__");
    if (!script?.textContent) return null;

    let root;
    try {
      root = JSON.parse(script.textContent);
    } catch {
      return null;
    }

    const candidates = [];
    const compProps = root?.props?.pageProps?.componentProps;

    if (typeof compProps?.gdpClientCache === "string") {
      try {
        const cache = JSON.parse(compProps.gdpClientCache);
        for (const entry of Object.values(cache)) {
          if (entry && typeof entry === "object" && entry.property) {
            candidates.push(entry.property);
          }
        }
      } catch {
        // Ignore malformed cache
      }
    }

    if (compProps?.initialReduxState?.gdp?.building) {
      candidates.push(compProps.initialReduxState.gdp.building);
    }
    if (root?.props?.pageProps?.property) {
      candidates.push(root.props.pageProps.property);
    }

    if (candidates.length === 0) return null;

    if (targetZpid) {
      // Never fall back to stale #__NEXT_DATA__ from a previous listing after SPA navigation
      return candidates.find((p) => Number(p?.zpid) === targetZpid) || null;
    }

    return candidates.find(
      (p) =>
        Array.isArray(p?.responsivePhotos) ||
        Array.isArray(p?.originalPhotos) ||
        Array.isArray(p?.hugePhotos)
    ) || null;
  }

  function collectFromNextData(targetZpid) {
    const prop = findPropertyInNextData(targetZpid);
    if (!prop) return { urls: [], zpid: null, address: "" };

    const { add, urls } = makeCollector();
    const lists = [prop.responsivePhotos, prop.originalPhotos, prop.hugePhotos, prop.photos];
    for (const list of lists) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        add(pickBestPhotoUrl(item));
        if (urls.length >= MAX_PHOTOS) break;
      }
      if (urls.length > 0) break;
    }

    const addrParts = [prop.streetAddress, prop.city, prop.state, prop.zipcode].filter(Boolean);
    const propZpid = Number(prop.zpid) > 0 ? Number(prop.zpid) : null;
    return {
      urls: urls.slice(0, MAX_PHOTOS),
      zpid: propZpid,
      address: addrParts.length >= 2 ? `${prop.streetAddress}, ${prop.city}, ${prop.state} ${prop.zipcode || ""}`.trim() : "",
    };
  }

  function collectFromScopedDom() {
    const { add, urls } = makeCollector();

    const containers = [];
    for (const sel of GALLERY_SELECTORS) {
      for (const el of document.querySelectorAll(sel)) {
        if (!el.closest(EXCLUDED_ANCESTOR_SELECTOR)) {
          containers.push(el);
        }
      }
    }

    for (const container of containers) {
      for (const img of container.querySelectorAll("img")) {
        if (img.closest(EXCLUDED_ANCESTOR_SELECTOR)) continue;
        add(img.currentSrc || img.src);
        const srcset = img.getAttribute("srcset");
        if (srcset) {
          const last = srcset.split(",").pop()?.trim().split(/\s+/)[0];
          add(last);
        }
        if (urls.length >= MAX_PHOTOS) break;
      }
      if (urls.length >= MAX_PHOTOS) break;
    }

    return urls.slice(0, MAX_PHOTOS);
  }

  let lastSentKey = "";
  let navIntervalId = null;

  function isExtensionAlive() {
    try {
      return Boolean(chrome?.runtime?.id);
    } catch {
      return false;
    }
  }

  function stopObserver() {
    if (navIntervalId !== null) {
      clearInterval(navIntervalId);
      navIntervalId = null;
    }
  }

  function capture() {
    if (!isExtensionAlive()) {
      stopObserver();
      return;
    }

    const urlZpid = extractZpidFromUrl();
    // Only capture on an actual property detail page (never on search/map pages like /midland-tx/rentals/)
    if (!urlZpid && !location.pathname.includes("/homedetails/")) return;

    const nextResult = collectFromNextData(urlZpid);
    const isStaleNextData = Boolean(urlZpid && nextResult.zpid !== urlZpid);

    const zpid = urlZpid || nextResult.zpid;
    const address = nextResult.address || extractAddress(!isStaleNextData);

    let images = nextResult.urls;
    if (images.length === 0) {
      images = collectFromScopedDom();
    }
    if (images.length === 0 && zpid && !isStaleNextData) {
      const { add, urls } = makeCollector();
      add(document.querySelector('meta[property="og:image"]')?.getAttribute("content"));
      images = urls;
    }

    if (images.length === 0 || (!zpid && !address)) return;

    const key = `${zpid ?? address}:${images[0]}:${images.length}`;
    if (key === lastSentKey) return;
    lastSentKey = key;

    try {
      chrome.runtime.sendMessage(
        {
          type: "MRW_CAPTURE",
          payload: { zpid, address, images },
        },
        (resp) => {
          if (chrome.runtime.lastError) {
            console.warn("[MRW] Extension message error:", chrome.runtime.lastError.message);
            return;
          }
          if (!resp?.ok) {
            console.warn("[MRW] Capture failed:", resp);
          } else if (resp.data?.saved) {
            console.log(`[MRW] Captured ${resp.data.saved} photo(s) -> ${resp.endpoint}`);
          }
        }
      );
    } catch {
      // Extension was reloaded while this tab remained open
      stopObserver();
    }
  }

  function scheduleCapture() {
    setTimeout(capture, 1000);
    setTimeout(capture, 3000);
  }

  scheduleCapture();

  // Handle Zillow SPA client-side navigation between listings
  let lastPath = location.pathname;
  navIntervalId = setInterval(() => {
    if (!isExtensionAlive()) {
      stopObserver();
      return;
    }
    if (location.pathname !== lastPath) {
      lastPath = location.pathname;
      lastSentKey = "";
      scheduleCapture();
    }
  }, 1000);
})();

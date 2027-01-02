(() => {
  const MAX_PHOTOS = 30;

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

  function toTextList(val) {
    if (!val) return [];
    if (Array.isArray(val)) return val.map((v) => String(v ?? "").trim()).filter(Boolean);
    if (typeof val === "string") return val.split(/[,;]/).map((s) => s.trim()).filter(Boolean);
    return [];
  }

  function joinClean(val) {
    const list = toTextList(val);
    return list.length > 0 ? [...new Set(list)].join(", ") : null;
  }

  function extractDetailsFromProperty(prop) {
    if (!prop || typeof prop !== "object") return null;
    const rf = (prop.resoFacts && typeof prop.resoFacts === "object") ? prop.resoFacts : {};

    const description =
      typeof prop.description === "string" && prop.description.trim()
        ? prop.description.trim().slice(0, 6000)
        : null;

    const zillowPrice = Number(prop.price) > 0 ? Number(prop.price) : null;
    const homeStatus = typeof prop.homeStatus === "string" && prop.homeStatus.trim() ? prop.homeStatus.trim() : null;
    const rentZestimate = Number(prop.rentZestimate) > 0 ? Number(prop.rentZestimate) : null;

    const storiesRaw = rf.stories ?? prop.stories;
    const stories = Number(storiesRaw) > 0 ? Number(storiesRaw) : null;

    const garageRaw = rf.garageParkingCapacity ?? rf.garageSpaces ?? prop.garageSpaces;
    const garageSpaces = Number(garageRaw) > 0 ? Number(garageRaw) : null;

    const petParts = [];
    if (typeof rf.petPolicy === "string" && rf.petPolicy.trim()) petParts.push(rf.petPolicy.trim());
    if (Array.isArray(rf.petsAllowed) && rf.petsAllowed.length) petParts.push(rf.petsAllowed.join(", "));
    if (typeof rf.canRaisePets === "boolean") petParts.push(rf.canRaisePets ? "Pets allowed" : "No pets");
    if (rf.petsMaxWeight) petParts.push("Max " + rf.petsMaxWeight + " lbs");
    if (Array.isArray(rf.atAGlanceFacts)) {
      for (const f of rf.atAGlanceFacts) {
        const lbl = String(f?.factLabel || "").toLowerCase();
        const val = String(f?.factValue || "").trim();
        if (!val || val.toLowerCase() === "no data") continue;
        if (lbl.includes("pet") && !petParts.includes(val)) petParts.push(val);
      }
    }
    const petPolicy = petParts.length > 0 ? [...new Set(petParts)].join(" · ") : null;

    const laundry = joinClean(rf.laundryFeatures);
    const fencing = joinClean(rf.fencing);
    const appliances = [...new Set(toTextList(rf.appliances))].slice(0, 20);
    const cooling = joinClean(rf.cooling);
    const heating = joinClean(rf.heating);
    const depositAndFees =
      typeof rf.depositsAndFees === "string" && rf.depositsAndFees.trim()
        ? rf.depositsAndFees.trim()
        : joinClean(rf.depositsAndFees);
    const leaseTerm =
      typeof rf.leaseTerm === "string" && rf.leaseTerm.trim()
        ? rf.leaseTerm.trim()
        : joinClean(rf.leaseTerm);

    const rooms = [];
    if (Array.isArray(rf.rooms)) {
      for (const r of rf.rooms) {
        if (!r || typeof r !== "object") continue;
        const roomType = String(r.roomType || r.roomArea || "").trim();
        if (!roomType) continue;
        const level = r.roomLevel ? String(r.roomLevel).trim() : null;
        let dimensions = r.roomDimensions ? String(r.roomDimensions).trim() : null;
        if (!dimensions && r.roomLength && r.roomWidth) {
          dimensions = `${r.roomLength} x ${r.roomWidth}`;
        }
        rooms.push({ roomType, level, dimensions });
        if (rooms.length >= 25) break;
      }
    }

    const hasAny = Boolean(
      description || zillowPrice || homeStatus || rentZestimate || stories || garageSpaces ||
      petPolicy || laundry || fencing || appliances.length || cooling || heating ||
      depositAndFees || leaseTerm || rooms.length
    );
    if (!hasAny) return null;

    return {
      description,
      zillowPrice,
      homeStatus,
      rentZestimate,
      stories,
      garageSpaces,
      petPolicy,
      laundry,
      fencing,
      appliances,
      cooling,
      heating,
      depositAndFees,
      leaseTerm,
      rooms,
    };
  }

  function extractDetailsFromDom() {
    const descEl =
      document.querySelector('[data-testid="description"] article') ||
      document.querySelector('[data-testid="description"]') ||
      document.querySelector('[data-testid="home-description-text-description-text"]');
    const description = descEl?.textContent?.trim() ? descEl.textContent.trim().slice(0, 6000) : null;

    const priceEl = document.querySelector('[data-testid="price"]');
    const priceNum = priceEl?.textContent ? Number(priceEl.textContent.replace(/[^0-9]/g, "")) : 0;
    const zillowPrice = priceNum >= 300 && priceNum <= 50000 ? priceNum : null;

    if (!description && !zillowPrice) return null;
    return {
      description,
      zillowPrice,
      homeStatus: null,
      rentZestimate: null,
      stories: null,
      garageSpaces: null,
      petPolicy: null,
      laundry: null,
      fencing: null,
      appliances: [],
      cooling: null,
      heating: null,
      depositAndFees: null,
      leaseTerm: null,
      rooms: [],
    };
  }

  function collectFromNextData(targetZpid) {
    const prop = findPropertyInNextData(targetZpid);
    if (!prop) return { urls: [], zpid: null, address: "", details: null };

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
      details: extractDetailsFromProperty(prop),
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
    const details = nextResult.details || extractDetailsFromDom();

    let images = nextResult.urls;
    if (images.length === 0) {
      images = collectFromScopedDom();
    }
    if (images.length === 0 && zpid && !isStaleNextData) {
      const { add, urls } = makeCollector();
      add(document.querySelector('meta[property="og:image"]')?.getAttribute("content"));
      images = urls;
    }

    if ((images.length === 0 && !details) || (!zpid && !address)) return;

    const key = `${zpid ?? address}:${images[0] || ""}:${images.length}:${details?.description?.length || 0}:${details?.rooms?.length || 0}`;
    if (key === lastSentKey) return;
    lastSentKey = key;

    try {
      chrome.runtime.sendMessage(
        {
          type: "MRW_CAPTURE",
          payload: { zpid, address, images, details },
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

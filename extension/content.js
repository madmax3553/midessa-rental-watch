(() => {
  const MAX_PHOTOS = 8;

  function extractZpid() {
    const m = location.pathname.match(/\/(\d+)_zpid/);
    return m ? Number(m[1]) : null;
  }

  function extractAddress() {
    const h1 = document.querySelector("h1");
    if (h1?.textContent?.trim()) return h1.textContent.trim();
    const ogTitle = document.querySelector('meta[property="og:title"]')?.getAttribute("content");
    return ogTitle ? ogTitle.split("|")[0].trim() : "";
  }

  function upgradePhotoUrl(url) {
    // Prefer a crisp medium/large Zillow CDN variant while avoiding tiny thumbnails
    return url.replace(/-p_[a-z]\.(jpg|webp)$/i, "-cc_ft_960.jpg");
  }

  function collectImages() {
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

    add(document.querySelector('meta[property="og:image"]')?.getAttribute("content"));

    for (const img of document.querySelectorAll("img")) {
      add(img.currentSrc || img.src);
      const srcset = img.getAttribute("srcset");
      if (srcset) {
        const last = srcset.split(",").pop()?.trim().split(/\s+/)[0];
        add(last);
      }
      if (urls.length >= MAX_PHOTOS) break;
    }

    return urls.slice(0, MAX_PHOTOS);
  }

  let lastSentKey = "";

  function capture() {
    const zpid = extractZpid();
    const address = extractAddress();
    const images = collectImages();
    if (images.length === 0 || (!zpid && !address)) return;

    const key = `${zpid ?? address}:${images.length}`;
    if (key === lastSentKey) return;
    lastSentKey = key;

    chrome.runtime.sendMessage({
      type: "MRW_CAPTURE",
      payload: { zpid, address, images },
    });
  }

  // Initial capture + delayed retry after Zillow's React gallery hydrates
  setTimeout(capture, 1200);
  setTimeout(capture, 3500);
})();

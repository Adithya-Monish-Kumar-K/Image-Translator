// Keep reference so background progress messages can update the overlay
window.__imgTranslatorStatus = null;

// Listen for background OCR progress messages and update overlay when present
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.action === "ocr-progress" && window.__imgTranslatorStatus) {
    const pct = (typeof msg.progress === "number") ? Math.round(msg.progress * 100) + "%" : "";
    const statusText = (msg.status ? msg.status : "OCR") + (pct ? ` — ${pct}` : "");
    try {
      // update primary text
      window.__imgTranslatorStatus.setText(statusText);
      // append a line to log
      window.__imgTranslatorStatus.log && window.__imgTranslatorStatus.log(`Progress: ${statusText}`);
      console.log("Received OCR progress:", msg);
    } catch (e) {
      console.warn("Failed to update overlay with OCR progress", e);
    }
  }
  // allow other handlers to run
  return false;
});

// Listen for background message to translate an image in-place
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === "translate-image") {
    (async () => {
      try {
        const src = message.src;
        // Find image element matching src
        const imgs = Array.from(document.getElementsByTagName("img"));
        let img = imgs.find(i => i.src === src || i.currentSrc === src || i.src === decodeURIComponent(src));
        if (!img) {
          // fallback: match by endsWith
          img = imgs.find(i => src && ((i.src && i.src.endsWith(src)) || (i.currentSrc && i.currentSrc.endsWith(src))));
        }
        if (!img) {
          sendResponse({ success: false, error: "Image element not found on this page." });
          return;
        }

        // Create a status overlay while processing
        const status = createStatusOverlay(img, "Extracting text...");
        try {
          // If page already exposes Tesseract, use it. Otherwise call background OCR immediately.
          if (!window.Tesseract || typeof window.Tesseract.recognize !== "function") {
            // Do background OCR: prefer a data URL (extracted here) to avoid CORS fetch issues in background
            status.setText("OCR engine not available on page. Using extension OCR...");
            window.__imgTranslatorStatus = status;
            let dataUrlForBg = null;
            try { dataUrlForBg = await fetchImageAsDataUrl(src); } catch (e) { dataUrlForBg = null; }

            const bgOcrPromise = new Promise((resolve) => {
              chrome.runtime.sendMessage({ action: "ocr-in-background", src, dataUrl: dataUrlForBg }, (resp) => {
                if (chrome.runtime.lastError) resolve({ success: false, error: chrome.runtime.lastError.message });
                else resolve(resp || { success: false, error: "No response from background OCR" });
              });
            });

            // Wait up to 120s for background OCR (avoid indefinite hang)
            const bgResp = await Promise.race([
              bgOcrPromise,
              new Promise((res) => setTimeout(() => res({ success: false, error: "Background OCR timed out" }), 120000))
            ]);

            window.__imgTranslatorStatus = window.__imgTranslatorStatus || null;
            if (!bgResp || !bgResp.success) {
              const errMsg = bgResp?.error || "unknown";
              status.setText("Background OCR failed: " + errMsg);
              console.error("Background OCR error:", errMsg);

              // Append a small actionable hint/button so the user can open the image in a new tab and retry
              createOpenImageAction(status, src, "Open image in new tab to retry OCR");

              // keep overlay for a short while so the user reads it
              setTimeout(() => status.remove(), 8000);
              sendResponse({ success: false, error: bgResp?.error || "Background OCR failed" });
              return;
            }

            const extractedText = bgResp.text || "";
            if (!extractedText.trim()) {
              status.setText("No text found in image (background OCR).");
              setTimeout(() => status.remove(), 2500);
              sendResponse({ success: false, error: "No text found in image." });
              return;
            }

            status.setText("Translating with Gemini...");
            chrome.runtime.sendMessage({ action: "translate", text: extractedText }, (resp) => {
              if (chrome.runtime.lastError) {
                status.setText("Translation request failed.");
                setTimeout(() => status.remove(), 3000);
                sendResponse({ success: false, error: chrome.runtime.lastError.message });
                return;
              }
              const translated = resp?.translated;
              if (!translated || translated.startsWith("Error:")) {
                status.setText("Translation failed.");
                setTimeout(() => status.remove(), 3000);
                sendResponse({ success: false, error: translated || "Translation failed." });
                return;
              }
              status.setText("Rendering translation...");
              // Overlay translated text over the image (replace visual)
              overlayTranslatedTextOverImage(img, translated);
              // show final status for a moment then remove
              status.setText("Done");
              setTimeout(() => status.remove(), 1500);
              sendResponse({ success: true });
            });
            return;
          }

          // Run OCR on the image element with progress reporting
          status.setText("Running OCR...");
          let ocrResult;
          try {
            if (!window.Tesseract || typeof window.Tesseract.recognize !== "function") {
              throw new Error("Tesseract is not available after loading.");
            }
            ocrResult = await window.Tesseract.recognize(img, "eng", {
              logger: m => {
                if (m && typeof m.progress === "number") {
                  const pct = Math.round(m.progress * 100);
                  status.setText(`${m.status || "OCR"} — ${pct}%`);
                } else if (m && m.status) {
                  status.setText(m.status);
                }
              }
            });
          } catch (e) {
            // try recognizing via data URL if direct element recognition fails (CORS)
            const dataUrl = await fetchImageAsDataUrl(src) || img.src;
            if (!dataUrl) {
              throw e;
            }
            if (!window.Tesseract || typeof window.Tesseract.recognize !== "function") {
              throw new Error("Tesseract is not available to perform recognition.");
            }
            ocrResult = await window.Tesseract.recognize(dataUrl, "eng", {
              logger: m => {
                if (m && typeof m.progress === "number") {
                  const pct = Math.round(m.progress * 100);
                  status.setText(`${m.status || "OCR"} — ${pct}%`);
                } else if (m && m.status) {
                  status.setText(m.status);
                }
              }
            });
          }

          const extractedText = (ocrResult && (ocrResult.data?.text ?? ocrResult.text)) || "";
          if (!extractedText.trim()) {
            status.setText("No text found in image.");
            setTimeout(() => status.remove(), 2500);
            sendResponse({ success: false, error: "No text found in image." });
            return;
          }

          status.setText("Translating with Gemini...");
          // Ask background to translate
          chrome.runtime.sendMessage({ action: "translate", text: extractedText }, (resp) => {
            if (chrome.runtime.lastError) {
              status.setText("Translation request failed.");
              setTimeout(() => status.remove(), 3000);
              sendResponse({ success: false, error: chrome.runtime.lastError.message });
              return;
            }
            const translated = resp?.translated;
            if (!translated || translated.startsWith("Error:")) {
              status.setText("Translation failed.");
              setTimeout(() => status.remove(), 3000);
              sendResponse({ success: false, error: translated || "Translation failed." });
              return;
            }
            status.setText("Rendering translation...");
            // Overlay translated text over the image (replace visual)
            overlayTranslatedTextOverImage(img, translated);
            // show final status for a moment then remove
            status.setText("Done");
            setTimeout(() => status.remove(), 1500);
            sendResponse({ success: true });
          });
        } catch (e) {
          status.setText("Error: " + e.message);
          setTimeout(() => status.remove(), 3000);
          sendResponse({ success: false, error: e.message });
        }
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true; // async
  }
});

// Utility: load external script (unchanged) but allow extension URLs
function loadScript(src) {
  return new Promise((resolve, reject) => {
    // already added?
    if (document.querySelector(`script[src="${src}"]`)) {
      return resolve();
    }
    const s = document.createElement("script");
    s.src = src;
    s.crossOrigin = "anonymous";
    s.onload = () => resolve();
    s.onerror = (e) => reject(new Error("Failed to load script " + src));
    (document.head || document.documentElement).appendChild(s);
  });
}

// Utility: fetch image and return data URL (may fail due to CORS)
async function fetchImageAsDataUrl(url) {
  try {
    const resp = await fetch(url, { mode: "cors" });
    if (!resp.ok) return null;
    const blob = await resp.blob();
    return await new Promise((res) => {
      const r = new FileReader();
      r.onload = () => res(r.result);
      r.readAsDataURL(blob);
    });
  } catch (e) {
    return null;
  }
}

// Create a visible status overlay positioned over the image
function createStatusOverlay(img, initialText) {
  const rect = img.getBoundingClientRect();
  const wrapper = document.createElement("div");
  wrapper.className = "img-translator-status";

  // detect if image or ancestor is fixed-positioned and use fixed if so
  let useFixed = false;
  let el = img;
  while (el && el !== document.body) {
    try {
      const cs = getComputedStyle(el);
      if (cs && cs.position === "fixed") { useFixed = true; break; }
    } catch (e) { /* ignore */ }
    el = el.parentElement;
  }

  // outer wrapper styles
  Object.assign(wrapper.style, {
    position: useFixed ? "fixed" : "absolute",
    left: (rect.left + (useFixed ? 0 : window.scrollX)) + "px",
    top: (rect.top + (useFixed ? 0 : window.scrollY)) + "px",
    width: rect.width + "px",
    height: rect.height + "px",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    textAlign: "center",
    zIndex: 2147483647,
    pointerEvents: "none",
    boxSizing: "border-box",
    padding: "6px",
    gap: "6px"
  });

  // main text box
  const box = document.createElement("div");
  Object.assign(box.style, {
    backgroundColor: "rgba(0,0,0,0.75)",
    color: "#fff",
    padding: "8px 12px",
    borderRadius: "6px",
    boxShadow: "0 2px 10px rgba(0,0,0,0.5)",
    maxWidth: "95%",
    fontSize: "14px",
    lineHeight: "1.2",
    overflowWrap: "break-word",
    pointerEvents: "none",
    whiteSpace: "pre-wrap"
  });
  box.textContent = initialText;

  // log area (small) so we can append stage logs
  const logBox = document.createElement("div");
  Object.assign(logBox.style, {
    backgroundColor: "rgba(0,0,0,0.5)",
    color: "#fff",
    padding: "6px",
    borderRadius: "6px",
    maxWidth: "95%",
    maxHeight: Math.max(40, rect.height * 0.25) + "px",
    overflow: "auto",
    fontSize: "12px",
    textAlign: "left",
    whiteSpace: "pre-wrap",
    pointerEvents: "none"
  });
  logBox.textContent = ""; // empty initially

  wrapper.appendChild(box);
  wrapper.appendChild(logBox);
  document.body.appendChild(wrapper);

  // reposition on scroll/resize
  function reposition() {
    const r = img.getBoundingClientRect();
    wrapper.style.left = (r.left + (useFixed ? 0 : window.scrollX)) + "px";
    wrapper.style.top = (r.top + (useFixed ? 0 : window.scrollY)) + "px";
    wrapper.style.width = r.width + "px";
    wrapper.style.height = r.height + "px";
    // adapt log height if needed
    logBox.style.maxHeight = Math.max(40, r.height * 0.25) + "px";
  }
  window.addEventListener("scroll", reposition);
  window.addEventListener("resize", reposition);

  // Provide methods to update text and append logs
  const statusObj = {
    el: wrapper,
    setText(text) {
      box.textContent = text;
    },
    log(line) {
      try {
        const ts = new Date().toISOString().split("T")[1].split(".")[0];
        logBox.textContent += `[${ts}] ${line}\n`;
        logBox.scrollTop = logBox.scrollHeight;
      } catch (e) { console.warn("status log failed", e); }
    },
    remove() {
      try {
        wrapper.remove();
      } catch (e) {}
      window.removeEventListener("scroll", reposition);
      window.removeEventListener("resize", reposition);
    }
  };

  return statusObj;
}

// Overlay translated text on top of the image (keeps image as visual background)
function overlayTranslatedTextOverImage(img, translatedText) {
  const rect = img.getBoundingClientRect();
  const overlay = document.createElement("div");
  overlay.className = "image-translate-overlay";
  Object.assign(overlay.style, {
    position: "absolute",
    left: (rect.left + window.scrollX) + "px",
    top: (rect.top + window.scrollY) + "px",
    width: rect.width + "px",
    height: rect.height + "px",
    backgroundImage: `url(${img.src})`,
    backgroundSize: "contain",
    backgroundRepeat: "no-repeat",
    backgroundPosition: "center",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    textAlign: "center",
    zIndex: 2147483647,
    pointerEvents: "none",
    boxSizing: "border-box",
    padding: "8px"
  });

  const textBox = document.createElement("div");
  textBox.textContent = translatedText;
  Object.assign(textBox.style, {
    backgroundColor: "rgba(0,0,0,0.6)",
    color: "white",
    padding: "8px",
    borderRadius: "6px",
    maxHeight: "100%",
    overflow: "auto",
    width: "100%",
    boxSizing: "border-box",
    fontSize: Math.max(12, Math.min(20, rect.height / 10)) + "px",
    lineHeight: "1.2",
    whiteSpace: "pre-wrap",
    pointerEvents: "none"
  });

  overlay.appendChild(textBox);
  document.body.appendChild(overlay);

  // hide original image visually (but keep layout)
  img.style.visibility = "hidden";

  // reposition overlay on scroll/resize
  function reposition() {
    const r = img.getBoundingClientRect();
    overlay.style.left = (r.left + window.scrollX) + "px";
    overlay.style.top = (r.top + window.scrollY) + "px";
    overlay.style.width = r.width + "px";
    overlay.style.height = r.height + "px";
    textBox.style.fontSize = Math.max(12, Math.min(20, r.height / 10)) + "px";
  }
  window.addEventListener("scroll", reposition);
  window.addEventListener("resize", reposition);

  // Add a keyboard handler: pressing Escape removes overlay and restores image
  function handleKey(e) {
    if (e.key === "Escape") {
      cleanup();
    }
  }
  window.addEventListener("keydown", handleKey);

  function cleanup() {
    overlay.remove();
    img.style.visibility = "";
    window.removeEventListener("scroll", reposition);
    window.removeEventListener("resize", reposition);
    window.removeEventListener("keydown", handleKey);
  }

  // auto-remove after 5 minutes to avoid leftover overlays
  setTimeout(cleanup, 5 * 60 * 1000);
}

// New helper: create an action button near the overlay to open the image in a new tab
function createOpenImageAction(statusObj, imageUrl, label) {
  try {
    // statusObj.el is the wrapper created in createStatusOverlay
    const wrapper = statusObj.el;
    if (!wrapper) return;

    // avoid adding multiple buttons
    if (wrapper.querySelector(".img-translator-open-link")) return;

    const action = document.createElement("a");
    action.className = "img-translator-open-link";
    action.textContent = label || "Open image in new tab";
    Object.assign(action.style, {
      display: "inline-block",
      marginTop: "8px",
      background: "#fff",
      color: "#000",
      padding: "6px 8px",
      borderRadius: "4px",
      textDecoration: "none",
      pointerEvents: "auto",
      cursor: "pointer",
      fontSize: "12px"
    });
    action.href = imageUrl || "#";
    action.target = "_blank";
    action.rel = "noopener noreferrer";

    // Also add click handler to close overlay when opening image
    action.addEventListener("click", () => {
      try { statusObj.remove(); } catch (e) {}
    });

    // append to wrapper's log area or main box if present
    // prefer the second child (logBox) if available
    if (wrapper.children && wrapper.children.length >= 2) {
      wrapper.children[1].appendChild(action);
    } else {
      wrapper.appendChild(action);
    }
  } catch (e) {
    console.warn("Failed to create open-image action:", e);
  }
}

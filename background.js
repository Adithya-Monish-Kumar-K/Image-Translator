// Create (or recreate) the image context menu
function createContextMenu() {
  try {
    chrome.contextMenus.removeAll(() => {
      chrome.contextMenus.create({
        id: "translate-image",
        title: "Translate image using Image Translate",
        contexts: ["image"]
      }, () => {
        if (chrome.runtime.lastError) {
          console.error("contextMenus.create error:", chrome.runtime.lastError);
        } else {
          console.log("Context menu created: Translate image using Image Translate");
        }
      });
    });
  } catch (e) {
    console.error("Failed to create context menu:", e);
  }
}

// Ensure menu exists on background script load (covers reloads during development)
createContextMenu();

// Also ensure it's created when the extension is installed/updated
chrome.runtime.onInstalled.addListener(() => {
  createContextMenu();
});

// Helper: get API key from storage or packaged .env (no hard-coded fallback)
function getApiKey() {
  return new Promise((resolve) => {
    try {
      chrome.storage.sync.get(["apiKey"], async (items) => {
        if (chrome.runtime.lastError) {
          console.warn("chrome.storage.sync.get error:", chrome.runtime.lastError);
        }
        if (items && items.apiKey) {
          return resolve(items.apiKey);
        }

        // Try to load a packaged .env file via runtime URL
        try {
          const envUrl = chrome.runtime.getURL(".env");
          const resp = await fetch(envUrl);
          if (resp && resp.ok) {
            const txt = await resp.text();
            // match lines like: API_KEY=your_key or API_KEY="your_key"
            const m = txt.match(/^\s*API_KEY\s*=\s*("?)(.+?)\1\s*$/m);
            if (m && m[2]) {
              return resolve(m[2].trim());
            }
          }
        } catch (e) {
          console.warn("Failed to load .env:", e);
        }

        // No key found
        resolve(null);
      });
    } catch (e) {
      console.warn("Storage lookup failed, returning null:", e);
      resolve(null);
    }
  });
}

// Helper: call the Generative Language REST endpoint similar to cheatler background.js
async function generateContentWithFetch(prompt) {
  const API_KEY = await getApiKey(); // set via chrome.storage.sync.set({ apiKey: "YOUR_KEY" })
  if (!API_KEY) throw new Error("Missing API key. Store it in chrome.storage (key: apiKey).");

  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash-exp:generateContent?key=${encodeURIComponent(API_KEY)}`;
  const body = {
    contents: [
      { parts: [{ text: prompt }] }
    ],
    generationConfig: {
      temperature: 0.2,
      maxOutputTokens: 1024
    }
  };

  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });

  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    throw new Error(`API error ${resp.status}: ${text}`);
  }

  const data = await resp.json();
  // match the shape used in your other file: candidates[0].content.parts[0].text
  const text =
    data?.candidates?.[0]?.content?.parts?.[0]?.text ??
    data?.output?.[0]?.content?.[0]?.text ??
    null;

  if (!text) throw new Error("No text returned from model.");
  return text;
}

// Helper: convert data URL to Blob
function dataUrlToBlob(dataUrl) {
  // dataUrl = "data:[<mediatype>][;base64],<data>"
  const parts = dataUrl.split(',');
  if (parts.length !== 2) throw new Error("Invalid data URL");
  const meta = parts[0]; // e.g. data:image/png;base64
  const isBase64 = meta.indexOf(';base64') !== -1;
  const contentType = meta.split(':')[1].split(';')[0] || 'application/octet-stream';
  let raw;
  if (isBase64) {
    raw = atob(parts[1]);
    const rawLength = raw.length;
    const uInt8Array = new Uint8Array(rawLength);
    for (let i = 0; i < rawLength; ++i) {
      uInt8Array[i] = raw.charCodeAt(i);
    }
    return new Blob([uInt8Array], { type: contentType });
  } else {
    // percent-encoded
    raw = decodeURIComponent(parts[1]);
    return new Blob([raw], { type: contentType });
  }
}

// Helper: perform OCR in background using bundled Tesseract (accepts either dataUrl or src)
async function ocrImageInBackground(options) {
  const { src, dataUrl, tabId } = options || {};
  let blob = null;

  if (dataUrl) {
    try {
      blob = dataUrlToBlob(dataUrl);
    } catch (e) {
      // fall through to try fetch
      console.warn("Invalid dataUrl provided, will attempt fetch:", e);
      blob = null;
    }
  }

  if (!blob) {
    // fetch image (may fail for cross-origin without CORS)
    let resp;
    try {
      resp = await fetch(src, { mode: "cors" });
      if (!resp.ok) {
        // try without mode (some servers behave differently)
        resp = await fetch(src);
      }
    } catch (e) {
      throw new Error("Failed to fetch image for OCR: " + e.message);
    }
    if (!resp || !resp.ok) {
      throw new Error("Failed to fetch image for OCR: " + (resp ? resp.status : "network error"));
    }
    blob = await resp.blob();
  }

  // ensure Tesseract is available in background
  if (typeof Tesseract === "undefined" || typeof Tesseract.recognize !== "function") {
    throw new Error("Tesseract not available in background.");
  }

  // Use logger to forward progress to content script (if tabId provided)
  const logger = (m) => {
    try {
      if (tabId) {
        chrome.tabs.sendMessage(tabId, {
          action: "ocr-progress",
          status: m?.status,
          progress: typeof m?.progress === "number" ? m.progress : undefined
        }, () => { /* ignore errors */ });
      }
    } catch (e) {
      console.warn("Failed to forward OCR progress:", e);
    }
  };

  try {
    // Use explicit worker instance that loads the worker and core from extension URLs (no blob:)
    const workerOpts = {
      // Use extension-hosted worker/core so the background can create a normal Worker (not a blob)
      workerPath: chrome.runtime.getURL("worker.min.js"),
      corePath: chrome.runtime.getURL("tesseract-core.wasm.js"),
      // Keep langPath remote or point to local tessdata/ if you include language files in the extension
      langPath: "https://tessdata.projectnaptha.com/4.0.0",
      workerBlobURL: false
    };

    // Create worker with logger that also forwards progress to the page
    const worker = Tesseract.createWorker({
      logger: (m) => {
        // forward progress to content script and to the local logger
        logger(m);
      },
      workerPath: workerOpts.workerPath,
      corePath: workerOpts.corePath,
      langPath: workerOpts.langPath,
      workerBlobURL: workerOpts.workerBlobURL
    });

    await worker.load();
    await worker.loadLanguage("eng+spa+jpn+kor");
    await worker.initialize("eng+spa+jpn+kor");

    // Ensure Tesseract receives a File (has a .name). Some inputs (blob: URLs) produce plain Blobs
    // that lack a .name, causing internal checks like t.name.endsWith(...) to throw.
    let inputForTesseract = blob;
    if (!(blob instanceof File)) {
      try {
        const mime = blob.type || "";
        let ext = "png";
        if (mime) {
          const parts = mime.split("/");
          if (parts[1]) ext = parts[1].split("+")[0];
          if (ext === "jpeg") ext = "jpg";
        }
        const filename = `image.${ext}`;
        inputForTesseract = new File([blob], filename, { type: blob.type || "image/png" });
        console.log("Wrapped Blob into File for Tesseract:", filename, "mime:", blob.type);
      } catch (wrapErr) {
        console.warn("Failed to wrap Blob into File, will pass raw Blob:", wrapErr);
        inputForTesseract = blob;
      }
    }

    const result = await worker.recognize(inputForTesseract);
    await worker.terminate();

    const extracted = (result && (result.data?.text ?? result.text)) || "";
    return extracted;
  } catch (err) {
    // Detect likely worker/CSP errors and return a clearer message
    const msg = (err && err.message) ? err.message.toLowerCase() : "";
    const isWorkerCsp =
      msg.includes("worker") ||
      msg.includes("worker-src") ||
      msg.includes("blob:") ||
      msg.includes("script-src") ||
      msg.includes("wasm") ||
      msg.includes("failed to load dynamically imported module");

    if (isWorkerCsp) {
      const friendly = "Worker/CSP blocked: the browser prevented Tesseract worker from running. " +
        "Try opening the image in a new tab or in the extension popup to run OCR, or install the extension as a signed addon (some pages block blob workers).";
      console.error("Background OCR worker/CSP error:", err);
      throw new Error(friendly + " (orig: " + (err.message || String(err)) + ")");
    }

    // Generic failure
    console.error("Background OCR recognition error:", err);
    throw new Error("OCR processing failed: " + (err.message || String(err)));
  }
}

// Message handler: use fetch-based call for translation and background OCR
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  console.log("background.onMessage received:", message?.action);

  if (message.action === "translate") {
    (async () => {
      try {
        const prompt = `Translate this to English:\n${message.text}`;
        const translatedText = await generateContentWithFetch(prompt);
        sendResponse({ translated: translatedText });
      } catch (e) {
        console.error("translate error:", e);
        sendResponse({ translated: "Error: " + e.message });
      }
    })();
    return true; // Keep the message channel open for async response
  }

  if (message.action === "ocr-in-background") {
    let responded = false;
    (async () => {
      try {
        const tabId = sender?.tab?.id;
        console.log("Starting background OCR for", message.src, "from tab", tabId);
        const extractedText = await ocrImageInBackground({ src: message.src, dataUrl: message.dataUrl, tabId });
        responded = true;
        sendResponse({ success: true, text: extractedText });
      } catch (e) {
        console.error("Background OCR error:", e);
        responded = true;
        sendResponse({ success: false, error: e.message });
      }
    })();

    // Safety: if the async handler doesn't respond within 120s, reply with a timeout error
    setTimeout(() => {
      if (!responded) {
        console.warn("Background OCR timed out for", message.src);
        try { sendResponse({ success: false, error: "Background OCR timed out" }); } catch (e) { /* ignore */ }
      }
    }, 120000);

    return true; // Keep the message channel open for async response
  }

  // Keep channel open by default (avoid "went out of scope")
  return true;
});

// Keep context menu click behavior: send message to content script in same tab to process/replace the image
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== "translate-image") return;
  const src = info.srcUrl || info.linkUrl || info.pageUrl || "";
  if (!tab || !tab.id) {
    console.error("No tab available to send message to.");
    return;
  }
  chrome.tabs.sendMessage(tab.id, { action: "translate-image", src }, (resp) => {
    if (chrome.runtime.lastError) {
      // content script might not be injected yet or page may have blocked injection
      console.error("sendMessage error:", chrome.runtime.lastError.message);
    } else {
      console.log("Content script response:", resp);
    }
  });
});
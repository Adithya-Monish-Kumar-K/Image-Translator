import { GoogleGenAI } from "@google/genai";

let ai = null;

// --- Added: lightweight UI log and helper
let logEl = document.getElementById("log");
if (!logEl) {
  logEl = document.createElement("pre");
  logEl.id = "log";
  Object.assign(logEl.style, {
    maxHeight: "140px",
    overflow: "auto",
    whiteSpace: "pre-wrap",
    fontSize: "12px",
    marginTop: "8px",
    background: "#fafafa",
    padding: "6px",
    borderRadius: "4px",
    border: "1px solid #eee"
  });
  resultEl.parentElement.appendChild(logEl);
}
function log(msg, level = "log") {
  const ts = new Date().toISOString();
  console[level](`[ImageTranslator ${ts}]`, msg);
  logEl.textContent += `[${ts}] ${msg}\n`;
  logEl.scrollTop = logEl.scrollHeight;
}

// --- Added: overlay translation on preview
function overlayPreviewTranslation(text) {
  const existing = document.getElementById("popup-translation-overlay");
  if (existing) existing.remove();
  const container = previewEl.parentElement;
  container.style.position = container.style.position || "relative";
  const overlay = document.createElement("div");
  overlay.id = "popup-translation-overlay";
  Object.assign(overlay.style, {
    position: "absolute",
    left: previewEl.offsetLeft + "px",
    top: previewEl.offsetTop + "px",
    width: previewEl.width + "px",
    height: previewEl.height + "px",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    pointerEvents: "none",
    zIndex: 9999
  });
  const box = document.createElement("div");
  box.textContent = text;
  Object.assign(box.style, {
    backgroundColor: "rgba(0,0,0,0.75)",
    color: "#fff",
    padding: "8px",
    borderRadius: "6px",
    maxWidth: "95%",
    textAlign: "center",
    whiteSpace: "pre-wrap"
  });
  overlay.appendChild(box);
  container.appendChild(overlay);
  setTimeout(() => overlay.remove(), 5 * 60 * 1000);
}

// Parse image URL from query string
const params = new URLSearchParams(location.search);
const imageUrl = params.get("image");
if (!imageUrl) {
  statusEl.textContent = "No image URL provided.";
} else {
  statusEl.textContent = "Preparing...";
  // initialize AI first, then proceed
  initAiAndStart().then((ready) => {
    if (!ready) return;
    statusEl.textContent = "Loading image...";
    previewEl.src = imageUrl;
    previewEl.onload = () => { runOcrAndTranslate(imageUrl); };
    previewEl.onerror = () => { statusEl.textContent = "Failed to load image."; };
  });
}

// Helper: get API key from storage or packaged .env
async function getApiKey() {
  // try chrome.storage.sync first
  try {
    const items = await new Promise((resolve) => {
      try {
        chrome.storage.sync.get(["apiKey"], (res) => resolve(res || {}));
      } catch (e) {
        resolve({});
      }
    });
    if (items && items.apiKey) return items.apiKey;
  } catch (e) {
    console.warn("storage lookup failed:", e);
  }

  // try packaged .env
  try {
    const envUrl = chrome.runtime.getURL(".env");
    const resp = await fetch(envUrl);
    if (resp && resp.ok) {
      const txt = await resp.text();
      const m = txt.match(/^\s*API_KEY\s*=\s*("?)(.+?)\1\s*$/m);
      if (m && m[2]) return m[2].trim();
    }
  } catch (e) {
    console.warn("Failed to load .env:", e);
  }

  return null;
}

// Initialize AI client and then set up preview/onload
async function initAiAndStart() {
  statusEl.textContent = "Initializing...";
  log("Loading API key...");

  const key = await getApiKey();
  if (!key) {
    const msg = "Missing API key. Set chrome.storage.sync { apiKey } or add .env with API_KEY.";
    statusEl.textContent = msg;
    log(msg, "error");
    return false;
  }

  try {
    ai = new GoogleGenAI({ apiKey: key });
    log("GoogleGenAI client initialized.");
    return true;
  } catch (e) {
    console.error("Failed to initialize GoogleGenAI:", e);
    statusEl.textContent = "Failed to initialize AI client.";
    log("AI init error: " + e.message, "error");
    return false;
  }
}

async function runOcrAndTranslate(imageSrc) {
  try {
    statusEl.textContent = "Downloading image...";
    log("Starting: fetch image " + imageSrc);

    // Fetch image as blob and convert to data URL for Tesseract
    const resp = await fetch(imageSrc, { mode: "cors" }).catch((e) => { log("Fetch error: " + (e?.message||e), "error"); return null; });
    if (!resp || !resp.ok) {
      statusEl.textContent = "Failed to fetch image. If it is cross-origin, try opening a direct image URL.";
      log("Fetch failed: response not ok");
      return;
    }
    const blob = await resp.blob();
    const reader = new FileReader();
    reader.readAsDataURL(blob);
    const dataUrl = await new Promise((res) => { reader.onload = () => res(reader.result); });

    statusEl.textContent = "Running OCR...";
    log("Initializing Tesseract worker");

    // Load tesseract via global (import map points to tesseract.js bundle)
    const Tesseract = await import("tesseract.js");
    const { createWorker } = Tesseract;
    const worker = createWorker({
      logger: m => {
        if (m && typeof m.progress === "number") {
          const pct = Math.round(m.progress * 100);
          statusEl.textContent = `OCR — ${pct}%`;
          log(`OCR progress: ${m.status || "progress"} ${pct}%`);
        } else if (m && m.status) {
          statusEl.textContent = m.status;
          log(`OCR status: ${m.status}`);
        }
      }
    });

    await worker.load();
    log("Worker loaded");
    await worker.loadLanguage("eng+spa+jpn+kor");
    log("Language eng+spa+jpn+kor loaded");
    await worker.initialize("eng+spa+jpn+kor");
    log("Worker initialized");

    const { data: { text } } = await worker.recognize(dataUrl);
    await worker.terminate();
    log("OCR extracted text (first 500 chars): " + (text ? text.slice(0, 500) : "<empty>"));
    // --- ADDED: console logs for debugging
    console.log("OCR full extracted text:", text);
    console.log("OCR extracted text length:", text ? text.length : 0);
    // if empty, make it obvious
    if (!text || !text.trim()) {
      console.warn("OCR result is empty or whitespace. Nothing will be sent to Gemini.");
      log("Warning: OCR result empty. Aborting translation send.");
      statusEl.textContent = "OCR found no text.";
      resultEl.textContent = "Extracted text:\n" + (text || "<empty>") + "\n\nNo text to translate.";
      overlayPreviewTranslation("Extracted:\n" + (text || "<none>"));
      return;
    }

    statusEl.textContent = "Translating...";
    resultEl.textContent = "Extracted text:\n" + text + "\n\nTranslating...";
    overlayPreviewTranslation("Extracted:\n" + (text || "<none>"));

    // Send extracted text to Gemini
    const prompt = `Translate this to English:\n${text}`;
    log("Sending prompt to Gemini:\n" + prompt);
    // --- ADDED: console log the prompt being sent
    console.log("Prompt sent to Gemini:", prompt);

    const response = await ai.models.generateContent({
      model: "gemini-2.5-flash",
      contents: prompt,
    });

    log("Gemini response (raw): " + JSON.stringify(response));
    // --- ADDED: console log the raw response and derived translation
    console.log("Gemini raw response:", response);

    // prefer known shapes
    const translated = response?.candidates?.[0]?.content?.parts?.[0]?.text ?? response?.text ?? response?.output?.[0]?.content?.[0]?.text ?? "(no translation)";
    console.log("Derived translated text:", translated);

    statusEl.textContent = "Done";
    resultEl.textContent = "Extracted text:\n" + text + "\n\nTranslation:\n" + translated;
    overlayPreviewTranslation(translated);
    log("Displayed translation (first 500 chars): " + (translated ? translated.slice(0,500) : "<empty>"));

  } catch (e) {
    statusEl.textContent = "Error";
    resultEl.textContent = "Error: " + e.message;
    log("runOcrAndTranslate error: " + e.message, "error");
  }
}
import { API } from "../config/api";

async function requestTranslation(text, targetLang, filter = false) {
  const endpoint = filter ? "/api/translate-filter" : "/api/translate";
  try {
    const response = await fetch(`${API}${endpoint}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, target: targetLang }),
    });
    if (response.ok) {
      const data = await response.json();
      return {
        translated: data.translated || text,
        beeped: data.beeped || false,
      };
    }
  } catch { }

  // Our own server could not be reached: ask the fallback service directly.
  try {
    const target = targetLang === "no" ? "nb" : targetLang === "lb" ? "de" : targetLang;
    const response = await fetch(
      `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text.slice(0, 500))}&langpair=Autodetect|${target}`
    );
    if (response.ok) {
      const data = await response.json();
      const translated = data.responseData?.translatedText;
      // Never show a service's error message as if it were the caption.
      const usable =
        Number(data.responseStatus) === 200 &&
        typeof translated === "string" &&
        translated &&
        !/MYMEMORY WARNING|INVALID (SOURCE|TARGET) LANGUAGE|QUERY LENGTH LIMIT/i.test(translated);
      if (usable) return { translated, beeped: false };
    }
  } catch { }

  return { translated: text, beeped: false };
}

export async function translateText(text, targetLang) {
  if (!text) return text;
  const result = await requestTranslation(text, targetLang);
  return result.translated;
}

export async function translateAndFilter(originalText, targetLang) {
  if (!originalText) return { translated: originalText, beeped: false };
  return requestTranslation(originalText, targetLang, true);
}
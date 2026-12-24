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

  try {
    const target = targetLang === "no" ? "nb" : targetLang === "lb" ? "de" : targetLang;
    const response = await fetch(
      `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text.slice(0, 500))}&langpair=aut|${target}&de=speakapp@conference.io`
    );
    if (response.ok) {
      const data = await response.json();
      const translated = data.responseData?.translatedText;
      if (translated && !translated.includes("MYMEMORY WARNING")) {
        return { translated, beeped: false };
      }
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
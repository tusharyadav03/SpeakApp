// Languages offered for captions and translation.
//   code   what the app, the speech model and the translator all use
//   tts    voice locale used when captions are read aloud
export const LANGUAGES = [
  { code: "en", label: "🇬🇧 English", tts: "en-US" },
  { code: "fr", label: "🇫🇷 Français", tts: "fr-FR" },
  { code: "de", label: "🇩🇪 Deutsch", tts: "de-DE" },
  { code: "es", label: "🇪🇸 Español", tts: "es-ES" },
  { code: "it", label: "🇮🇹 Italiano", tts: "it-IT" },
  { code: "pt", label: "🇵🇹 Português", tts: "pt-PT" },
  { code: "nl", label: "🇳🇱 Nederlands", tts: "nl-NL" },
  { code: "lb", label: "🇱🇺 Lëtzebuergesch", tts: "de-DE" },
  { code: "hi", label: "🇮🇳 हिन्दी", tts: "hi-IN" },
  { code: "ar", label: "🇸🇦 العربية", tts: "ar-SA" },
  { code: "zh", label: "🇨🇳 中文", tts: "zh-CN" },
  { code: "ja", label: "🇯🇵 日本語", tts: "ja-JP" },
  { code: "ko", label: "🇰🇷 한국어", tts: "ko-KR" },
  { code: "ru", label: "🇷🇺 Русский", tts: "ru-RU" },
  { code: "uk", label: "🇺🇦 Українська", tts: "uk-UA" },
  { code: "tr", label: "🇹🇷 Türkçe", tts: "tr-TR" },
  { code: "pl", label: "🇵🇱 Polski", tts: "pl-PL" },
  { code: "ro", label: "🇷🇴 Română", tts: "ro-RO" },
  { code: "sv", label: "🇸🇪 Svenska", tts: "sv-SE" },
  { code: "da", label: "🇩🇰 Dansk", tts: "da-DK" },
  { code: "fi", label: "🇫🇮 Suomi", tts: "fi-FI" },
  { code: "no", label: "🇳🇴 Norsk", tts: "nb-NO" },
  { code: "el", label: "🇬🇷 Ελληνικά", tts: "el-GR" },
  { code: "cs", label: "🇨🇿 Čeština", tts: "cs-CZ" },
  { code: "hu", label: "🇭🇺 Magyar", tts: "hu-HU" },
  { code: "bg", label: "🇧🇬 Български", tts: "bg-BG" },
  { code: "hr", label: "🇭🇷 Hrvatski", tts: "hr-HR" },
  { code: "sr", label: "🇷🇸 Српски", tts: "sr-RS" },
  { code: "sk", label: "🇸🇰 Slovenčina", tts: "sk-SK" },
  { code: "sl", label: "🇸🇮 Slovenščina", tts: "sl-SI" },
  { code: "et", label: "🇪🇪 Eesti", tts: "et-EE" },
  { code: "lv", label: "🇱🇻 Latviešu", tts: "lv-LV" },
  { code: "lt", label: "🇱🇹 Lietuvių", tts: "lt-LT" },
  { code: "ca", label: "🇪🇸 Català", tts: "ca-ES" },
  { code: "bn", label: "🇧🇩 বাংলা", tts: "bn-IN" },
  { code: "ur", label: "🇵🇰 اردو", tts: "ur-PK" },
  { code: "pa", label: "🇮🇳 ਪੰਜਾਬੀ", tts: "pa-IN" },
  { code: "mr", label: "🇮🇳 मराठी", tts: "mr-IN" },
  { code: "gu", label: "🇮🇳 ગુજરાતી", tts: "gu-IN" },
  { code: "ta", label: "🇮🇳 தமிழ்", tts: "ta-IN" },
  { code: "te", label: "🇮🇳 తెలుగు", tts: "te-IN" },
  { code: "kn", label: "🇮🇳 ಕನ್ನಡ", tts: "kn-IN" },
  { code: "ml", label: "🇮🇳 മലയാളം", tts: "ml-IN" },
  { code: "ne", label: "🇳🇵 नेपाली", tts: "ne-NP" },
  { code: "fa", label: "🇮🇷 فارسی", tts: "fa-IR" },
  { code: "he", label: "🇮🇱 עברית", tts: "he-IL" },
  { code: "id", label: "🇮🇩 Bahasa Indonesia", tts: "id-ID" },
  { code: "ms", label: "🇲🇾 Bahasa Melayu", tts: "ms-MY" },
  { code: "vi", label: "🇻🇳 Tiếng Việt", tts: "vi-VN" },
  { code: "th", label: "🇹🇭 ไทย", tts: "th-TH" },
  { code: "tl", label: "🇵🇭 Filipino", tts: "fil-PH" },
  { code: "sw", label: "🇰🇪 Kiswahili", tts: "sw-KE" },
  { code: "af", label: "🇿🇦 Afrikaans", tts: "af-ZA" },
];

export const LANG_CODES = LANGUAGES.map((l) => l.code);

const BY_CODE = new Map(LANGUAGES.map((l) => [l.code, l]));

/** "🇫🇷 Français" for "fr"; the bare code if the language is not in the list. */
export const langLabel = (code) => BY_CODE.get(code)?.label || code || "";

/** "Français" for "fr" (label without the flag). */
export const langName = (code) => langLabel(code).replace(/^\S+\s/, "");

export const ttsLocale = (code) => BY_CODE.get(code)?.tts || code;

// Browser locale → one of our codes ("pt-BR" → "pt", "nb-NO" → "no").
const ALIASES = { nb: "no", nn: "no", iw: "he", fil: "tl", in: "id", cmn: "zh", yue: "zh" };
export function toLangCode(locale) {
  if (typeof locale !== "string") return null;
  const base = locale.toLowerCase().split(/[-_]/)[0];
  const code = ALIASES[base] || base;
  return BY_CODE.has(code) ? code : null;
}

/** The language this device is set to, if we support it; otherwise English. */
export function deviceLang() {
  try {
    const list = navigator.languages?.length ? navigator.languages : [navigator.language];
    for (const l of list) {
      const code = toLangCode(l);
      if (code) return code;
    }
  } catch {
    /* no navigator */
  }
  return "en";
}

const STORE_KEY = "sa_caption_lang";

/** The language this person reads captions in (their last choice, else the device's). */
export function preferredLang() {
  try {
    const saved = toLangCode(localStorage.getItem(STORE_KEY));
    if (saved) return saved;
  } catch {
    /* storage blocked */
  }
  return deviceLang();
}

export function rememberLang(code) {
  try {
    localStorage.setItem(STORE_KEY, code);
  } catch {
    /* storage blocked */
  }
}

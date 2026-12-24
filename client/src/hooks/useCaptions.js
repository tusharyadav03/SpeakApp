// ─── Captions on the listener's side ────────────────────────────────────────
// The room sends each caption once, in the language it was spoken in. Every
// screen (host, guest phone, projector) turns it into the language its own
// reader picked. These hooks do that, sharing one cache per page so a sentence
// is translated once no matter how many panels show it.
//
//   useCaptionFeed(socket)        → { transcript, interim }   what was said
//   useCaptionLang()              → [lang, setLang]           reader's language
//   useTranslations(entries,lang) → (entry) => text|undefined finished captions
//   useInterim(interim, lang)     → { text, translated }|null sentence in progress
//   useLatestCaption(transcript, interim) → { text, speaker, interim }|null   one-line view

import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import { preferredLang, rememberLang } from "../config/languages";
import { translateText, translateAndFilter } from "../services/translation";

/* ─── What language was this caption spoken in? ─── */
export function spokenLang(entry) {
  const lang = entry?.lang || "";
  // The small speech model sometimes writes Hindi in Urdu letters. Say so, so
  // the translator turns it back into the script a Hindi reader expects.
  if (lang === "hi" && /[\u0600-\u06FF]/.test(entry.text || "")) return "ur";
  return lang;
}

/* ─── Reader's language, shared by every panel on the page ─── */
let currentLang = null;
const langSubs = new Set();

export function useCaptionLang() {
  if (currentLang === null) currentLang = preferredLang();
  const [lang, setLocal] = useState(currentLang);
  useEffect(() => {
    langSubs.add(setLocal);
    setLocal(currentLang);
    // Another window of this browser (the projector) follows the choice too.
    const onStorage = (e) => {
      if (e.key !== "sa_caption_lang") return;
      const next = preferredLang();
      if (next === currentLang) return;
      currentLang = next;
      langSubs.forEach((fn) => fn(next));
    };
    window.addEventListener("storage", onStorage);
    return () => {
      langSubs.delete(setLocal);
      window.removeEventListener("storage", onStorage);
    };
  }, []);
  const setLang = (code) => {
    currentLang = code;
    rememberLang(code);
    langSubs.forEach((fn) => fn(code));
  };
  return [lang, setLang];
}

/* ─── Finished captions ─── */
const cache = new Map(); // "id|lang" → translated text
const flying = new Set();
const subs = new Set();
const CACHE_MAX = 600;

function ensure(entry, lang) {
  if (!entry || entry.id == null) return;
  const key = `${entry.id}|${lang}`;
  if (cache.has(key) || flying.has(key)) return;
  const source = spokenLang(entry);
  if (source && source === lang) {
    cache.set(key, entry.text); // already in the reader's language
    return;
  }
  flying.add(key);
  const job =
    entry.beeped && entry.originalText
      ? translateAndFilter(entry.originalText, lang, source).then((r) => r.translated)
      : translateText(entry.text, lang, source);
  job
    .then(
      (t) => cache.set(key, t || entry.text),
      () => cache.set(key, entry.text),
    )
    .finally(() => {
      flying.delete(key);
      if (cache.size > CACHE_MAX) {
        let n = cache.size - CACHE_MAX + 50;
        for (const k of cache.keys()) {
          if (n-- <= 0) break;
          cache.delete(k);
        }
      }
      subs.forEach((fn) => fn());
    });
}

/**
 * Translates `entries` into `lang` in the background.
 * Returns a lookup: the translation, or undefined while it is on its way
 * (show the original text meanwhile).
 */
export function useTranslations(entries, lang) {
  const [, bump] = useReducer((n) => n + 1, 0);
  useEffect(() => {
    subs.add(bump);
    return () => subs.delete(bump);
  }, []);
  useEffect(() => {
    entries.forEach((e) => ensure(e, lang));
  }, [entries, lang]);
  return (entry) => {
    const done = cache.get(`${entry.id}|${lang}`);
    if (done !== undefined) return done;
    // Spoken in the reader's own language: nothing to wait for.
    const source = spokenLang(entry);
    return source && source === lang ? entry.text : undefined;
  };
}

/* ─── The sentence still being spoken ─── */
export function useInterim(interim, lang) {
  const [done, setDone] = useState(null); // { seg, lang, source, text }
  const latest = useRef(null);
  const waiting = useRef(null);
  const busy = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const source = interim ? spokenLang(interim) : "";
  const same = !!interim && !!source && source === lang;

  useEffect(() => {
    latest.current = interim ? { seg: interim.seg, lang } : null;
    if (!interim || same) {
      waiting.current = null;
      return;
    }
    // One request at a time; if newer words arrive meanwhile, only the newest
    // is translated next.
    waiting.current = { seg: interim.seg, text: interim.text, lang, source };
    if (busy.current) return;
    busy.current = true;
    (async () => {
      while (waiting.current && alive.current) {
        const job = waiting.current;
        waiting.current = null;
        let text = null;
        try {
          text = await translateText(job.text, job.lang, job.source);
        } catch {
          text = null;
        }
        const now = latest.current;
        if (alive.current && text && now && now.seg === job.seg && now.lang === job.lang) {
          setDone({ seg: job.seg, lang: job.lang, source: job.text, text });
        }
      }
      busy.current = false;
    })();
  }, [interim, lang, same]);

  if (!interim) return null;
  if (same) return { text: interim.text, translated: true };
  if (done && done.seg === interim.seg && done.lang === lang) return { text: done.text, translated: true };
  return { text: interim.text, translated: false };
}

/* ─── What was said in this room ─── */
const INTERIM_TTL = 7000; // a preview nobody replaced or finished is dropped

/**
 * Subscribes to the room's captions.
 * @param {import("socket.io-client").Socket} socket
 * @param {number} keep  how many finished captions to keep
 */
export function useCaptionFeed(socket, keep = 50) {
  const [transcript, setTranscript] = useState([]);
  const [interim, setInterim] = useState(null);

  useEffect(() => {
    if (!socket) return;
    let timer = null;
    const onFinal = (e) => {
      if (!e || e.id == null) return;
      setTranscript((p) => (p.some((x) => x.id === e.id) ? p : [...p.slice(-(keep - 1)), e]));
      // The finished sentence replaces its own preview.
      setInterim((cur) => (cur && (!e.seg || !cur.seg || e.seg >= cur.seg) ? null : cur));
    };
    const onInterim = (e) => {
      if (!e || !e.text) return;
      setInterim(e);
      clearTimeout(timer);
      timer = setTimeout(() => setInterim(null), INTERIM_TTL);
    };
    socket.on("transcript_update", onFinal);
    socket.on("transcript_interim", onInterim);
    return () => {
      clearTimeout(timer);
      socket.off("transcript_update", onFinal);
      socket.off("transcript_interim", onInterim);
    };
  }, [socket, keep]);

  return { transcript, interim };
}

/* ─── One line: the newest thing said, in the reader's language ─── */
export function useLatestCaption(transcript, interim) {
  const [lang] = useCaptionLang();
  const last = transcript[transcript.length - 1] || null;
  const tail = useMemo(() => (last ? [last] : []), [last]);
  const translationOf = useTranslations(tail, lang);
  const live = useInterim(interim, lang);
  if (live) return { text: live.text, speaker: interim.speaker, interim: true };
  if (last) return { text: translationOf(last) ?? last.text, speaker: last.speaker, interim: false };
  return null;
}

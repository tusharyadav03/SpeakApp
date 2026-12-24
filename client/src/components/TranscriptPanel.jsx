import React, { useState, useEffect, useRef } from "react";
import { MessageSquare, Volume2, VolumeX, Globe } from "lucide-react";
import { langLabel, langName } from "../config/languages";
import { playBeep, speakText, stopAllTTS } from "../services/tts";
import { useCaptionLang, useTranslations, useInterim, spokenLang } from "../hooks/useCaptions";
import LangSelect from "./LangSelect";

/**
 * Captions for the room, shown in the reader's own language.
 * @param {{transcript: object[], interim?: object|null, compact?: boolean}} props
 *   transcript  finished captions (oldest first)
 *   interim     the sentence still being spoken, if any
 */
export default function TranscriptPanel({ transcript, interim = null, compact = false }) {
  const [lang, setLang] = useCaptionLang();
  const [audioOn, setAudioOn] = useState(false);
  const spoken = useRef(new Set());
  const scrollRef = useRef(null);
  const translationOf = useTranslations(transcript, lang);
  const live = useInterim(interim, lang);

  // Preload voices
  useEffect(() => {
    if (window.speechSynthesis) {
      window.speechSynthesis.getVoices();
      window.speechSynthesis.onvoiceschanged = () =>
        window.speechSynthesis.getVoices();
    }
  }, []);

  const last = transcript[transcript.length - 1];
  const lastText = last ? translationOf(last) : undefined;

  // Keep the newest caption in view
  useEffect(() => {
    const t = setTimeout(() => {
      if (scrollRef.current)
        scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }, 50);
    return () => clearTimeout(t);
  }, [transcript.length, lastText, live?.text]);

  // Play beep when profanity is detected
  const lastBeepId = useRef(null);
  useEffect(() => {
    if (last?.beeped && last.id !== lastBeepId.current) {
      lastBeepId.current = last.id;
      playBeep();
    }
  }, [last?.id]);

  // Changing language starts the read-aloud voice afresh
  useEffect(() => {
    spoken.current.clear();
    stopAllTTS();
    setAudioOn(false);
  }, [lang]);

  useEffect(() => {
    if (!audioOn) {
      stopAllTTS();
      spoken.current.clear();
      return;
    }
    // Captions that were already on screen are not read out, except the newest.
    transcript.slice(0, -1).forEach((e) => spoken.current.add(`${e.id}-${lang}`));
  }, [audioOn]);

  // Read aloud: every caption that arrives while "Listen" is on, once, as
  // soon as its translation is ready (and the newest one when it is turned on).
  useEffect(() => {
    if (!audioOn) return;
    transcript.forEach((e) => {
      const key = `${e.id}-${lang}`;
      if (spoken.current.has(key)) return;
      const t = translationOf(e);
      if (!t) return;
      spoken.current.add(key);
      speakText(t, lang, e.beeped || false);
    });
  });

  const hasAny = transcript.length > 0 || !!live;

  return (
    <div className={`flex flex-col ${compact ? "" : "p-4"} h-full`} data-testid="captions">
      <div className="flex items-center justify-between mb-3 shrink-0">
        <h3 className="font-semibold flex items-center gap-2 text-sm text-slate-700">
          <MessageSquare size={14} className="text-blue-500" />
          Captions
          {hasAny && (
            <span className="flex items-center gap-1">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
              <span className="text-xs font-medium text-emerald-600">LIVE</span>
            </span>
          )}
        </h3>
        <div className="flex items-center gap-2">
          <button
            onClick={() => {
              if (!audioOn) {
                if (window.speechSynthesis) {
                  const u = new SpeechSynthesisUtterance("");
                  u.volume = 0;
                  window.speechSynthesis.speak(u);
                }
              }
              setAudioOn(!audioOn);
            }}
            title="Read the captions aloud in your language"
            className={`flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold transition-all ${
              audioOn
                ? "bg-emerald-50 text-emerald-700 border border-emerald-200"
                : "bg-slate-100 text-slate-500 border border-slate-200 hover:text-slate-700"
            }`}
          >
            {audioOn ? <Volume2 size={12} /> : <VolumeX size={12} />}
            {audioOn ? "Audio ON" : "Listen"}
          </button>
          <LangSelect value={lang} onChange={setLang} />
        </div>
      </div>
      <div className="mb-2 text-xs flex items-center gap-1.5 shrink-0 text-blue-500">
        <Globe size={11} /> Translated into {langLabel(lang)}
        {audioOn && <span className="ml-1 text-emerald-600">• Audio on</span>}
      </div>
      <div ref={scrollRef} className="flex-1 overflow-y-auto space-y-2 min-h-0">
        {!hasAny ? (
          <p className="text-sm text-slate-400 italic">
            Captions appear here when someone speaks, translated into the
            language you choose above.
          </p>
        ) : (
          transcript.map((e, i) => {
            const t = translationOf(e);
            const source = spokenLang(e);
            const foreign = t !== undefined && t !== e.text;
            return (
              <div
                key={e.id || i}
                data-testid="caption"
                data-lang={e.lang || ""}
                className={`rounded-xl p-3 ${
                  e.beeped
                    ? "bg-red-50 border border-red-200"
                    : "bg-slate-50 border border-slate-100"
                }`}
              >
                <div className="flex items-center gap-2">
                  <span className="font-semibold text-xs text-blue-600">
                    {e.speaker}
                  </span>
                  {source && source !== lang && (
                    <span className="text-[10px] font-medium text-slate-400">
                      spoke {langName(e.lang)}
                    </span>
                  )}
                  {e.beeped && (
                    <span className="text-[10px] font-medium text-red-500">
                      • filtered
                    </span>
                  )}
                </div>
                {/* The original shows at once; the translation replaces it when ready. */}
                <p
                  className={`mt-1 text-sm ${t === undefined ? "text-slate-500" : "text-slate-700"}`}
                  data-testid="caption-text"
                  data-translated={t !== undefined ? "1" : "0"}
                >
                  {t === undefined ? e.text : t}
                </p>
                {foreign && (
                  <p className="mt-1 text-xs text-slate-400 italic" data-testid="caption-original">
                    {e.text}
                  </p>
                )}
              </div>
            );
          })
        )}
        {live && (
          <div
            className="rounded-xl p-3 border border-dashed border-slate-200"
            data-testid="caption-interim"
          >
            <div className="flex items-center gap-2">
              <span className="font-semibold text-xs text-blue-600">{interim.speaker}</span>
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
            </div>
            <p className="mt-1 text-sm text-slate-500">{live.text} …</p>
          </div>
        )}
      </div>
    </div>
  );
}

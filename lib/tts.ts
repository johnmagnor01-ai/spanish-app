// Shared by the client (Listen tab) and the server (/api/tts) so both sides
// agree on exactly which text gets spoken. The server only speaks phrases that
// appear in DECKS after this normalisation, so nobody can use the route to
// generate arbitrary audio on your OpenAI bill.

export type TtsLang = 'es' | 'en'

export const TTS_MAX_CHARS = 300

export function normalizeForTts(raw: string): string {
  return raw
    .replace(/<[^>]+>/g, ' ')        // strip any HTML
    .replace(/\s*\/\s*/g, ', ')       // "a / b" -> "a, b"
    .replace(/\.{2,}|…/g, ',')        // "Desde mi punto de vista..." -> "..., "
    .replace(/[()"“”]/g, ' ')         // brackets and quotes read badly
    .replace(/\s+,/g, ',')
    .replace(/,(\s*,)+/g, ',')
    .replace(/\s+/g, ' ')
    .replace(/[,\s]+$/g, '')          // no trailing comma
    .replace(/^[,\s]+/g, '')
    .trim()
}

export function ttsUrl(text: string, lang: TtsLang): string {
  return `/api/tts?l=${lang}&t=${encodeURIComponent(text)}`
}

export const SILENCE_URL = '/audio/silence-1s.mp3'
export const AUDIO_CACHE = 'migo-audio-v1'

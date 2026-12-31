import { NextRequest } from 'next/server'
import { DECKS } from '@/lib/data'
import { normalizeForTts, TTS_MAX_CHARS } from '@/lib/tts'

export const runtime = 'nodejs'

// Only phrases that exist in DECKS (after normalisation) may be spoken.
let allowed: Set<string> | null = null
function allowedPhrases(): Set<string> {
  if (allowed) return allowed
  const set = new Set<string>()
  for (const deck of Object.values(DECKS)) {
    for (const item of deck.items) {
      const es = normalizeForTts(item.es)
      const en = normalizeForTts(item.en)
      if (es) set.add(es)
      if (en) set.add(en)
    }
  }
  allowed = set
  return set
}

const OPENAI_BASE = process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1'

const INSTRUCTIONS: Record<'es' | 'en', string> = {
  es: 'Speak clear, natural Mexican Spanish at a slightly slow, steady pace, like a patient teacher speaking to a learner.',
  en: 'Speak clear American English at a slightly slow, steady pace.',
}
const VOICE: Record<'es' | 'en', string> = { es: 'nova', en: 'alloy' }

async function synth(text: string, lang: 'es' | 'en', model: string) {
  const body: Record<string, unknown> = {
    model,
    voice: VOICE[lang],
    input: text,
    response_format: 'mp3',
  }
  if (model === 'gpt-4o-mini-tts') body.instructions = INSTRUCTIONS[lang]
  else body.speed = 0.9
  return fetch(`${OPENAI_BASE}/audio/speech`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  })
}

export async function GET(req: NextRequest) {
  const text = req.nextUrl.searchParams.get('t') ?? ''
  const lang = req.nextUrl.searchParams.get('l')

  if (!text || text.length > TTS_MAX_CHARS || (lang !== 'es' && lang !== 'en')) {
    return new Response('Bad request', { status: 400 })
  }
  if (!allowedPhrases().has(text)) {
    return new Response('Phrase not in any deck', { status: 403 })
  }
  if (!process.env.OPENAI_API_KEY) {
    return new Response('OPENAI_API_KEY is not set on the server', { status: 500 })
  }

  try {
    let res = await synth(text, lang, 'gpt-4o-mini-tts')
    if (!res.ok) res = await synth(text, lang, 'tts-1')
    if (!res.ok) {
      return new Response(`Text-to-speech failed (${res.status})`, { status: 502 })
    }
    const audio = await res.arrayBuffer()
    return new Response(audio, {
      status: 200,
      headers: {
        'Content-Type': 'audio/mpeg',
        // The same phrase always gives the same audio, so let the edge and the
        // phone cache it for a year. Each phrase is generated once.
        'Cache-Control': 'public, max-age=31536000, s-maxage=31536000, immutable',
      },
    })
  } catch {
    return new Response('Text-to-speech request failed', { status: 502 })
  }
}

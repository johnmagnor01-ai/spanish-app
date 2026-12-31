'use client'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { User } from '@supabase/supabase-js'
import { DECKS } from '@/lib/data'
import { createClient } from '@/lib/supabase'
import { saveSession, todayKey } from '@/lib/sync'
import { AUDIO_CACHE, SILENCE_URL, normalizeForTts, ttsUrl } from '@/lib/tts'

type Mode = 'es-en' | 'en-es'

interface PlayCard {
  deckKey: string
  deckLabel: string
  es: string
  en: string
  esText: string
  enText: string
}

function buildCards(deckKeys: string[]): PlayCard[] {
  const out: PlayCard[] = []
  for (const key of deckKeys) {
    const deck = DECKS[key]
    if (!deck) continue
    for (const item of deck.items) {
      const esText = normalizeForTts(item.es)
      const enText = normalizeForTts(item.en)
      if (!esText || !enText) continue
      out.push({ deckKey: key, deckLabel: deck.label, es: item.es, en: item.en, esText, enText })
    }
  }
  return out
}

function stepsFor(card: PlayCard, mode: Mode, gap: number): string[] {
  const es = ttsUrl(card.esText, 'es')
  const en = ttsUrl(card.enText, 'en')
  const sil = (n: number) => Array<string>(n).fill(SILENCE_URL)
  // No timers anywhere: every pause is a real silent audio track, because
  // timers are throttled or frozen once the phone screen locks.
  if (mode === 'es-en') return [es, ...sil(1), en, ...sil(1), es, ...sil(2)]
  return [en, ...sil(gap), es, ...sil(2)]
}

function shuffled<T>(arr: T[]): T[] {
  const a = arr.slice()
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a
}

export default function ListenTab({ user }: { user: User }) {
  const supabase = useMemo(() => createClient(), [])

  // settings
  const [selected, setSelected] = useState<string[]>([])
  const [mode, setMode] = useState<Mode>('es-en')
  const [gap, setGap] = useState(4)
  const [doShuffle, setDoShuffle] = useState(false)
  const [loop, setLoop] = useState(true)

  // player state
  const [active, setActive] = useState(false)
  const [paused, setPaused] = useState(false)
  const [cards, setCards] = useState<PlayCard[]>([])
  const [cardIdx, setCardIdx] = useState(0)
  const [message, setMessage] = useState('')

  // offline state
  const [online, setOnline] = useState(true)
  const [cachedUrls, setCachedUrls] = useState<Set<string>>(new Set())
  const [dl, setDl] = useState<{ running: boolean; done: number; total: number; failed: number }>(
    { running: false, done: 0, total: 0, failed: 0 }
  )

  // engine refs (the engine must not depend on React renders)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const cardsRef = useRef<PlayCard[]>([])
  const posRef = useRef({ c: 0, s: 0 })
  const activeRef = useRef(false)
  const stepLiveRef = useRef(false)
  const tokenRef = useRef(0)
  const blobMapRef = useRef<Map<string, string>>(new Map())
  const stepsCacheRef = useRef<Map<number, string[]>>(new Map())
  const preparedRef = useRef<{ key: string; promise: Promise<string | null> } | null>(null)
  const optsRef = useRef({ mode, gap, loop })
  const selectedRef = useRef<string[]>([])
  optsRef.current = { mode, gap, loop }
  selectedRef.current = selected

  // ---------- connectivity ----------
  useEffect(() => {
    setOnline(navigator.onLine)
    const on = () => setOnline(true)
    const off = () => setOnline(false)
    window.addEventListener('online', on)
    window.addEventListener('offline', off)
    return () => {
      window.removeEventListener('online', on)
      window.removeEventListener('offline', off)
    }
  }, [])

  // ---------- what is already downloaded ----------
  const refreshCached = useCallback(async () => {
    try {
      if (!('caches' in window)) return
      const cache = await caches.open(AUDIO_CACHE)
      const keys = await cache.keys()
      setCachedUrls(new Set(keys.map(k => k.url)))
    } catch {
      // Cache Storage not available
    }
  }, [])
  useEffect(() => { refreshCached() }, [refreshCached])

  const requiredUrls = useMemo(() => {
    const set = new Set<string>([SILENCE_URL])
    for (const c of buildCards(selected)) {
      set.add(ttsUrl(c.esText, 'es'))
      set.add(ttsUrl(c.enText, 'en'))
    }
    return Array.from(set)
  }, [selected])

  const haveCount = useMemo(() => {
    if (typeof window === 'undefined') return 0
    // Cache keys are normalised by the browser (for example ' becomes %27), so
    // normalise ours the same way before comparing.
    let n = 0
    for (const u of requiredUrls) if (cachedUrls.has(new URL(u, window.location.origin).href)) n++
    return n
  }, [requiredUrls, cachedUrls])

  const readyOffline = selected.length > 0 && haveCount === requiredUrls.length

  // ---------- audio resolution (cache first, then network) ----------
  const resolve = useCallback(async (url: string): Promise<string | null> => {
    const memo = blobMapRef.current.get(url)
    if (memo) return memo
    try {
      let res: Response | undefined
      if ('caches' in window) {
        const cache = await caches.open(AUDIO_CACHE)
        res = await cache.match(url)
        if (!res && navigator.onLine) {
          const net = await fetch(url)
          if (net.ok) {
            await cache.put(url, net.clone())
            res = net
          }
        }
      } else if (navigator.onLine) {
        const net = await fetch(url)
        if (net.ok) res = net
      }
      if (!res) return null
      const blob = await res.blob()
      const blobUrl = URL.createObjectURL(blob)
      blobMapRef.current.set(url, blobUrl)
      return blobUrl
    } catch {
      return null
    }
  }, [])

  const getSteps = useCallback((c: number): string[] => {
    const hit = stepsCacheRef.current.get(c)
    if (hit) return hit
    const card = cardsRef.current[c]
    const steps = card ? stepsFor(card, optsRef.current.mode, optsRef.current.gap) : []
    stepsCacheRef.current.set(c, steps)
    return steps
  }, [])

  // ---------- engine ----------
  const savePass = useCallback(() => {
    const decks = Array.from(new Set(cardsRef.current.map(c => c.deckKey)))
    for (const key of decks) {
      saveSession(supabase, {
        user_id: user.id,
        date: todayKey(),
        deck: key,
        cards_done: DECKS[key]?.items.length ?? 0,
      })
    }
  }, [supabase, user.id])

  // Next position after (c, s), or null when the queue is finished.
  const nextPos = useCallback((c: number, s: number): { c: number; s: number; wrapped: boolean } | null => {
    const steps = getSteps(c)
    if (s + 1 < steps.length) return { c, s: s + 1, wrapped: false }
    if (c + 1 < cardsRef.current.length) return { c: c + 1, s: 0, wrapped: false }
    if (optsRef.current.loop) return { c: 0, s: 0, wrapped: true }
    return null
  }, [getSteps])

  const stopEngine = useCallback(() => {
    tokenRef.current++
    activeRef.current = false
    stepLiveRef.current = false
    preparedRef.current = null
    const a = audioRef.current
    if (a) {
      a.onended = null
      a.pause()
      a.removeAttribute('src')
      a.load()
    }
    if ('mediaSession' in navigator) {
      navigator.mediaSession.playbackState = 'none'
    }
    setActive(false)
    setPaused(false)
  }, [])

  const playAtRef = useRef<(c: number, s: number) => Promise<void>>(async () => {})

  const playAt = useCallback(async (c: number, s: number): Promise<void> => {
    const my = ++tokenRef.current
    if (!activeRef.current) return
    posRef.current = { c, s }
    const card = cardsRef.current[c]
    if (!card) return
    setCardIdx(c)

    if ('mediaSession' in navigator) {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: card.es,
        artist: card.en,
        album: card.deckLabel,
        artwork: [
          { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
        ],
      })
      navigator.mediaSession.playbackState = 'playing'
    }

    const steps = getSteps(c)
    const url = steps[s]
    const key = `${c}:${s}`
    const prep = preparedRef.current
    const src = await (prep && prep.key === key ? prep.promise : resolve(url))
    if (my !== tokenRef.current || !activeRef.current) return

    const skipCard = () => {
      // This phrase is not downloaded and we are offline: skip the whole card.
      const nc = c + 1 < cardsRef.current.length ? c + 1 : (optsRef.current.loop ? 0 : -1)
      if (nc < 0) { finish(); return }
      void playAtRef.current(nc, 0)
    }
    const finish = () => {
      savePass()
      stopEngine()
      setMessage('Finished. Nice work.')
    }
    if (!src) {
      if (url === SILENCE_URL) {
        const np = nextPos(c, s)
        if (!np) { finish(); return }
        void playAtRef.current(np.c, np.s)
      } else {
        skipCard()
      }
      return
    }

    const audio = audioRef.current
    if (!audio) return
    audio.onended = () => {
      if (!stepLiveRef.current) return
      stepLiveRef.current = false
      const np = nextPos(c, s)
      if (!np) { finish(); return }
      if (np.wrapped) savePass()
      void playAtRef.current(np.c, np.s)
    }
    audio.src = src
    stepLiveRef.current = true
    try {
      await audio.play()
    } catch {
      if (my === tokenRef.current) {
        stepLiveRef.current = false
        setMessage('Audio was blocked. Tap Play again.')
        stopEngine()
      }
      return
    }

    // Prepare the next step now so switching tracks is instant, even with the screen locked.
    const np = nextPos(c, s)
    if (np) {
      const nurl = getSteps(np.c)[np.s]
      preparedRef.current = { key: `${np.c}:${np.s}`, promise: resolve(nurl) }
    }
  }, [getSteps, nextPos, resolve, savePass, stopEngine])
  playAtRef.current = playAt

  const skipTo = useCallback((delta: number) => {
    if (!activeRef.current) return
    const len = cardsRef.current.length
    if (!len) return
    const c = (posRef.current.c + delta + len) % len
    preparedRef.current = null
    void playAtRef.current(c, 0)
  }, [])

  const pauseResume = useCallback(() => {
    const a = audioRef.current
    if (!a || !activeRef.current) return
    if (a.paused) {
      a.play().catch(() => {})
      setPaused(false)
      if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing'
    } else {
      a.pause()
      setPaused(true)
      if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused'
    }
  }, [])

  function startPlayback() {
    if (!selected.length) { setMessage('Pick at least one deck.'); return }
    const list = buildCards(selected)
    if (!list.length) { setMessage('Those decks have no playable cards.'); return }
    if (!online && !readyOffline) {
      setMessage('You are offline and this selection is not downloaded. Parts will be skipped.')
    } else {
      setMessage('')
    }

    // Create the one audio element inside the tap, and "unlock" it with a silent
    // track right now. iPhones only allow later automatic track changes (screen
    // locked) on an element that was started by a tap.
    if (!audioRef.current) {
      const a = new Audio()
      a.preload = 'auto'
      audioRef.current = a
    }
    const a = audioRef.current
    a.onended = null
    stepLiveRef.current = false
    a.src = SILENCE_URL
    a.play().catch(() => {})

    const ordered = doShuffle ? shuffled(list) : list
    cardsRef.current = ordered
    stepsCacheRef.current = new Map()
    preparedRef.current = null
    setCards(ordered)
    activeRef.current = true
    setActive(true)
    setPaused(false)

    if ('mediaSession' in navigator) {
      navigator.mediaSession.setActionHandler('play', () => pauseResume())
      navigator.mediaSession.setActionHandler('pause', () => pauseResume())
      navigator.mediaSession.setActionHandler('nexttrack', () => skipTo(1))
      navigator.mediaSession.setActionHandler('previoustrack', () => skipTo(-1))
      navigator.mediaSession.setActionHandler('stop', () => stopEngine())
    }
    void playAtRef.current(0, 0)
  }

  useEffect(() => {
    return () => {
      stopEngine()
      blobMapRef.current.forEach(u => URL.revokeObjectURL(u))
      blobMapRef.current.clear()
    }
  }, [stopEngine])

  // ---------- download for offline ----------
  async function downloadSelected() {
    if (!selected.length) { setMessage('Pick at least one deck first.'); return }
    if (!navigator.onLine) { setMessage('You need internet to download. Connect, then tap Download.'); return }
    if (!('caches' in window)) { setMessage('This browser cannot store audio offline.'); return }
    setMessage('')
    const urls = requiredUrls
    setDl({ running: true, done: 0, total: urls.length, failed: 0 })
    try { await fetch('/') } catch { /* keeps the app shell cached by the service worker */ }
    const cache = await caches.open(AUDIO_CACHE)
    let done = 0
    let failed = 0
    let i = 0
    async function worker() {
      while (i < urls.length) {
        const url = urls[i++]
        let ok = false
        try {
          if (await cache.match(url)) {
            ok = true
          } else {
            for (let attempt = 0; attempt < 2 && !ok; attempt++) {
              const res = await fetch(url)
              if (res.ok) { await cache.put(url, res.clone()); ok = true }
            }
          }
        } catch { /* counted as failed below */ }
        if (ok) done++
        else failed++
        setDl({ running: true, done, total: urls.length, failed })
      }
    }
    await Promise.all([worker(), worker(), worker(), worker()])
    setDl({ running: false, done, total: urls.length, failed })
    await refreshCached()
    if (failed) setMessage(`${failed} clips failed to download. Tap Download again to retry.`)
    else setMessage('Downloaded. You can turn on airplane mode.')
  }

  // ---------- UI helpers ----------
  const deckEntries = Object.entries(DECKS)
  const totalCards = useMemo(
    () => selected.reduce((n, k) => n + (DECKS[k]?.items.length ?? 0), 0),
    [selected]
  )
  const toggleDeck = (key: string) =>
    setSelected(s => (s.includes(key) ? s.filter(k => k !== key) : [...s, key]))

  const pill = (on: boolean): React.CSSProperties => ({
    flex: 1, padding: '10px 8px', borderRadius: 10, cursor: 'pointer', fontSize: '0.8rem', fontWeight: 600,
    border: `1px solid ${on ? 'var(--accent)' : 'var(--border)'}`,
    background: on ? 'var(--accent-lo)' : 'var(--bg2)',
    color: on ? 'var(--accent)' : 'var(--fg2)',
  })

  // ---------- player view ----------
  if (active) {
    const card = cards[cardIdx]
    return (
      <div style={{ padding: '24px 20px', maxWidth: 480, margin: '0 auto' }}>
        <div style={{ display: 'flex', alignItems: 'center', marginBottom: 14, color: 'var(--fg2)', fontSize: '0.8rem' }}>
          <span>{card?.deckLabel}</span>
          <span style={{ marginLeft: 'auto' }}>{cardIdx + 1} / {cards.length}</span>
        </div>
        <div style={{ height: 4, background: 'var(--bg3)', borderRadius: 2, marginBottom: 24 }}>
          <div style={{
            height: '100%', borderRadius: 2, background: 'var(--accent)',
            width: `${cards.length ? ((cardIdx + 1) / cards.length) * 100 : 0}%`, transition: 'width 0.4s',
          }} />
        </div>
        <div style={{
          background: 'var(--bg2)', border: '1px solid var(--border)', borderRadius: 16,
          padding: '28px 24px', marginBottom: 20, minHeight: 160,
        }}>
          <div style={{ fontSize: '1.4rem', fontWeight: 700, lineHeight: 1.3, marginBottom: 10 }}>{card?.es}</div>
          <div style={{ fontSize: '1rem', color: 'var(--fg2)' }}>{card?.en}</div>
        </div>
        <div style={{ display: 'flex', gap: 10, marginBottom: 12 }}>
          <button onClick={() => skipTo(-1)} style={ctrlBtn}>⏮</button>
          <button onClick={pauseResume} style={{ ...ctrlBtn, flex: 2, background: 'var(--accent)', color: '#fff', border: 'none' }}>
            {paused ? '▶ Resume' : '⏸ Pause'}
          </button>
          <button onClick={() => skipTo(1)} style={ctrlBtn}>⏭</button>
        </div>
        <button onClick={() => { stopEngine(); savePass() }} style={{ ...ctrlBtn, width: '100%', color: 'var(--red)' }}>⏹ Stop</button>
        <p style={{ color: 'var(--fg2)', fontSize: '0.75rem', marginTop: 16, lineHeight: 1.5 }}>
          You can lock the screen. Controls stay on your lock screen. {!online && 'Offline: playing downloaded audio.'}
        </p>
        {message && <p style={{ color: 'var(--yellow)', fontSize: '0.8rem', marginTop: 8 }}>{message}</p>}
      </div>
    )
  }

  // ---------- setup view ----------
  return (
    <div style={{ padding: '24px 20px', maxWidth: 480, margin: '0 auto' }}>
      <div style={{ display: 'flex', alignItems: 'center', marginBottom: 6 }}>
        <h2 style={{ fontSize: '1.2rem', fontWeight: 700 }}>Listen</h2>
        <span style={{
          marginLeft: 'auto', fontSize: '0.72rem', padding: '3px 10px', borderRadius: 20,
          background: online ? 'var(--bg3)' : '#3a1d1d', color: online ? 'var(--fg2)' : 'var(--red)',
        }}>{online ? 'Online' : 'Offline'}</span>
      </div>
      <p style={{ color: 'var(--fg2)', fontSize: '0.85rem', marginBottom: 18 }}>
        Hands-free audio drills. Download once, then walk with airplane mode on.
      </p>

      <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
        <button onClick={() => setMode('es-en')} style={pill(mode === 'es-en')}>Spanish → English → Spanish</button>
        <button onClick={() => setMode('en-es')} style={pill(mode === 'en-es')}>English → pause → Spanish</button>
      </div>
      {mode === 'en-es' && (
        <div style={{ display: 'flex', gap: 8, marginBottom: 10, alignItems: 'center' }}>
          <span style={{ color: 'var(--fg2)', fontSize: '0.8rem' }}>Think time</span>
          {[2, 4, 6, 8].map(g => (
            <button key={g} onClick={() => setGap(g)} style={pill(gap === g)}>{g}s</button>
          ))}
        </div>
      )}
      <div style={{ display: 'flex', gap: 8, marginBottom: 18 }}>
        <button onClick={() => setDoShuffle(v => !v)} style={pill(doShuffle)}>🔀 Shuffle</button>
        <button onClick={() => setLoop(v => !v)} style={pill(loop)}>🔁 Loop</button>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', marginBottom: 8 }}>
        <span style={{ fontWeight: 700, fontSize: '0.9rem' }}>Decks</span>
        <span style={{ marginLeft: 8, color: 'var(--fg2)', fontSize: '0.8rem' }}>
          {selected.length} selected · {totalCards} cards
        </span>
        <button onClick={() => setSelected(deckEntries.map(([k]) => k))} style={linkBtn}>All</button>
        <button onClick={() => setSelected([])} style={linkBtn}>None</button>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 18 }}>
        {deckEntries.map(([key, d]) => {
          const on = selected.includes(key)
          return (
            <button key={key} onClick={() => toggleDeck(key)} style={{
              background: on ? 'var(--accent-lo)' : 'var(--bg2)',
              border: `1px solid ${on ? 'var(--accent)' : 'var(--border)'}`,
              borderRadius: 12, padding: '12px 14px', textAlign: 'left', cursor: 'pointer',
              display: 'flex', alignItems: 'center', gap: 12,
            }}>
              <div style={{ width: 10, height: 10, borderRadius: '50%', background: d.color, flexShrink: 0 }} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontWeight: 600, color: 'var(--fg)', fontSize: '0.88rem' }}>{d.label}</div>
                <div style={{ color: 'var(--fg2)', fontSize: '0.75rem' }}>{d.items.length} cards</div>
              </div>
              <span style={{ color: on ? 'var(--accent)' : 'var(--fg2)', fontSize: '1.1rem' }}>{on ? '✓' : '○'}</span>
            </button>
          )
        })}
      </div>

      <div style={{
        background: 'var(--bg2)', border: '1px solid var(--border)', borderRadius: 12,
        padding: '12px 14px', marginBottom: 12, fontSize: '0.82rem', color: 'var(--fg2)',
      }}>
        {selected.length === 0 && 'Pick decks to see offline status.'}
        {selected.length > 0 && readyOffline && <span style={{ color: 'var(--green)' }}>✓ Ready offline ({requiredUrls.length} clips downloaded)</span>}
        {selected.length > 0 && !readyOffline && !dl.running && `${haveCount} of ${requiredUrls.length} clips downloaded`}
        {dl.running && `Downloading… ${dl.done} / ${dl.total}${dl.failed ? ` · ${dl.failed} failed` : ''}`}
        {dl.running && (
          <div style={{ height: 4, background: 'var(--bg3)', borderRadius: 2, marginTop: 8 }}>
            <div style={{ height: '100%', borderRadius: 2, background: 'var(--accent)', width: `${dl.total ? ((dl.done + dl.failed) / dl.total) * 100 : 0}%` }} />
          </div>
        )}
      </div>

      <div style={{ display: 'flex', gap: 10 }}>
        <button onClick={downloadSelected} disabled={dl.running} style={{ ...ctrlBtn, flex: 1, opacity: dl.running ? 0.6 : 1 }}>
          ⬇ Download for offline
        </button>
        <button onClick={startPlayback} style={{ ...ctrlBtn, flex: 1, background: 'var(--accent)', color: '#fff', border: 'none' }}>
          ▶ Play
        </button>
      </div>
      {message && <p style={{ color: 'var(--yellow)', fontSize: '0.8rem', marginTop: 12, lineHeight: 1.5 }}>{message}</p>}
    </div>
  )
}

const ctrlBtn: React.CSSProperties = {
  background: 'var(--bg2)', border: '1px solid var(--border)', color: 'var(--fg)',
  borderRadius: 12, padding: '16px 14px', fontSize: '0.95rem', fontWeight: 700, cursor: 'pointer',
}
const linkBtn: React.CSSProperties = {
  background: 'none', border: 'none', color: 'var(--accent)', cursor: 'pointer',
  fontSize: '0.8rem', marginLeft: 10,
}

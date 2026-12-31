// Study progress is saved to Supabase. When the phone is offline (a 5 AM walk
// in airplane mode, for example) the row is kept in localStorage and uploaded
// the next time the app is open and online.

import type { SupabaseClient } from '@supabase/supabase-js'

const KEY = 'migo_pending_sessions'

export interface SessionRow {
  user_id: string
  date: string
  deck: string
  cards_done: number
}

function read(): SessionRow[] {
  try {
    const raw = localStorage.getItem(KEY)
    return raw ? (JSON.parse(raw) as SessionRow[]) : []
  } catch {
    return []
  }
}

function write(rows: SessionRow[]) {
  try {
    localStorage.setItem(KEY, JSON.stringify(rows))
  } catch {
    // storage unavailable: nothing more we can do
  }
}

function enqueue(row: SessionRow) {
  const rows = read().filter(
    r => !(r.user_id === row.user_id && r.date === row.date && r.deck === row.deck)
  )
  rows.push(row)
  write(rows)
}

async function upsert(supabase: SupabaseClient, row: SessionRow): Promise<boolean> {
  try {
    const { error } = await supabase
      .from('study_sessions')
      .upsert(row, { onConflict: 'user_id,date,deck' })
    return !error
  } catch {
    return false
  }
}

// Returns true if saved to the server, false if it was queued for later.
export async function saveSession(supabase: SupabaseClient, row: SessionRow): Promise<boolean> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    enqueue(row)
    return false
  }
  const ok = await upsert(supabase, row)
  if (!ok) enqueue(row)
  return ok
}

export async function flushPending(supabase: SupabaseClient, userId: string): Promise<void> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) return
  const rows = read()
  if (!rows.length) return
  const remaining: SessionRow[] = []
  for (const row of rows) {
    if (row.user_id !== userId) {
      remaining.push(row)
      continue
    }
    const ok = await upsert(supabase, row)
    if (!ok) remaining.push(row)
  }
  write(remaining)
}

export function todayKey(): string {
  return new Date().toISOString().slice(0, 10)
}

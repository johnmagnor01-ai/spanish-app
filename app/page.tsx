'use client'
import { useEffect, useState } from 'react'
import { createClient } from '@/lib/supabase'
import Auth from '@/components/Auth'
import App from '@/components/App'
import type { User } from '@supabase/supabase-js'

const USER_KEY = 'migo_cached_user'

function readCachedUser(): User | null {
  try {
    const raw = localStorage.getItem(USER_KEY)
    return raw ? (JSON.parse(raw) as User) : null
  } catch {
    return null
  }
}
function writeCachedUser(user: User | null) {
  try {
    if (user) localStorage.setItem(USER_KEY, JSON.stringify(user))
    else localStorage.removeItem(USER_KEY)
  } catch {
    // storage unavailable
  }
}

export default function Home() {
  const [user, setUser] = useState<User | null>(null)
  const [loading, setLoading] = useState(true)
  const supabase = createClient()

  useEffect(() => {
    supabase.auth.getSession().then(({ data: { session }, error }) => {
      if (session?.user) {
        writeCachedUser(session.user)
        setUser(session.user)
      } else if (!navigator.onLine || error) {
        // Offline (or the server could not be reached) and the saved login has
        // expired: keep working with the last signed-in user. Study progress is
        // queued and uploaded later.
        setUser(readCachedUser())
      } else {
        writeCachedUser(null)
        setUser(null)
      }
      setLoading(false)
    })
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
      if (session?.user) {
        writeCachedUser(session.user)
        setUser(session.user)
      } else if (event === 'SIGNED_OUT') {
        writeCachedUser(null)
        setUser(null)
      } else if (navigator.onLine) {
        setUser(null)
      }
      // If offline and there is no session, ignore the event so the cached user stays.
    })
    return () => subscription.unsubscribe()
  }, [])

  if (loading) return (
    <div style={{ display:'flex', alignItems:'center', justifyContent:'center', height:'100vh', background:'var(--bg)' }}>
      <div style={{ color:'var(--accent)', fontSize:'2rem', fontWeight:800 }}>Migo</div>
    </div>
  )

  return user ? <App user={user} /> : <Auth />
}

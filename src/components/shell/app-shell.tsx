'use client'

import { useState, useMemo, useEffect, useRef } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { io } from 'socket.io-client'
import { toast } from 'sonner'
import { Bell, Menu, Plus, Radio, Megaphone, Mail, CalendarCheck, AlertTriangle, X } from 'lucide-react'
import { useAuth } from '@/lib/store/auth-store'
import { useCurrentUser } from '@/lib/store/current-user-store'
import { useLiveAlerts } from '@/lib/store/live-alerts-store'
import { useLiveFeedStore } from '@/lib/store/live-feed-store'
import { readSessionToken } from '@/lib/auth-session-token'
import { signOut } from '@/lib/signout'
// PHASE 8B — realtime transport bridge (Supabase Realtime broadcast, with
// the socket.io event-stream as the dev-only fallback). The bridge maps
// broadcast payloads onto the SAME `school-event` frame type the Phase-8A
// socket handlers consumed, so every downstream consumer is unchanged.
import {
  getRealtimeConfig,
  startRealtimeBridge,
  stopRealtimeBridge,
  type RealtimeBridgeHandle,
  type StreamEvent,
} from '@/lib/realtime/client'
// SaaS-STAGE-2A — the shell footer reflects the signed-in school's REAL
// identity: server session school name (current-user store) → school
// settings server/local identity → neutral 'Our School'. Extracted to
// src/lib/hooks so the account menu reads the SAME truth (no tenant-
// registry fallback anywhere on an authenticated surface).
import { useShellSchoolName } from '@/lib/hooks/use-shell-school-name'
import { cn } from '@/lib/utils'
import { formatINR } from '@/lib/format'
import { APP_VERSION } from '@/lib/app-version'
// ARCH-RESET-2c — role display labels + permission-aware nav foundation
// (labels feed the sidebar identity chip / user block).
import { ROLE_LABELS } from '@/lib/nav/role-nav'
import { ThemeToggle } from '@/components/shared/theme-toggle'
import { CommandPalette } from '@/components/shared/command-palette'
import type { ShellProps } from './app-shell/types'
import { modeStorageKey, schoolNavigation, type SchoolMode } from '@/lib/nav/school-mode'
import { LiteHome, LiteHomeContext, ModePicker, useSchoolMode } from './app-shell/school-mode'
import { SidebarAside } from './app-shell/sidebar-aside'
import { StudentSidebar } from '@/components/student/shell/student-sidebar'
import { NotificationsDropdown, type NotificationItem } from './app-shell/notifications-dropdown'
import { ProfileDropdownTrigger, ProfileDropdown } from './app-shell/profile-dropdown'

export type { NavGroup, NavItem } from './app-shell/types'

// Relative time formatter for notification timestamps
function formatRelativeTime(input?: string): string {
  if (!input) return ''
  const then = new Date(input).getTime()
  if (Number.isNaN(then)) return input
  const diffSec = Math.floor((Date.now() - then) / 1000)
  if (diffSec < 60) return 'just now'
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin}m ago`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return `${diffHr}h ago`
  const diffDay = Math.floor(diffHr / 24)
  if (diffDay < 7) return `${diffDay}d ago`
  return new Date(then).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })
}

// Human labels for payment channel codes (stream toasts)
const STREAM_METHOD_LABELS: Record<string, string> = {
  UPI: 'UPI', CARD: 'Card', NETBANKING: 'Net Banking', CASH: 'Cash', CHEQUE: 'Cheque', WALLET: 'Wallet',
}

// StreamEvent (the `school-event` frame shape) now comes from
// @/lib/realtime/client — the single source shared by BOTH transports.

export function AppShell({ groups: allowedGroups, activeKey, onNavigate, role, roleLabel, children, quickAction }: ShellProps) {
  const [collapsed, setCollapsed] = useState(false)
  const [mobileOpen, setMobileOpen] = useState(false)
  const [notifOpen, setNotifOpen] = useState(false)
  const [profileOpen, setProfileOpen] = useState(false)
  // A11y — refs used to restore focus after Escape closes the mobile
  // drawer / profile dropdown (focus returns to the trigger that opened
  // them instead of falling to <body>).
  const menuBtnRef = useRef<HTMLButtonElement | null>(null)
  const profileBtnRef = useRef<HTMLButtonElement | null>(null)
  const [cmdOpen, setCmdOpen] = useState(false)
  const [notifList, setNotifList] = useState<NotificationItem[]>([])
  // STABILIZATION — the bell NEVER renders fabricated notifications. The
  // former static mock list ("₹9,500 from Aadhya Menon", "96 employees" …
  // from @/lib/mock/operations) is retired: 'loading' → 'live' (even an
  // honestly-empty feed, e.g. super admin) or 'error'.
  const [notifSource, setNotifSource] = useState<'live' | 'loading' | 'error'>('loading')
  // Real-time event stream status (PHASE 8B: Supabase Realtime bridge, or
  // the dev-only socket.io event-stream fallback :3003 via the gateway)
  const [streamLive, setStreamLive] = useState(false)
  // ── PHASE 7.5-D — suspended / dead-session guard ─────────────────────
  // An ALREADY-SIGNED-IN user whose school is suspended mid-session (the
  // platform revokes the school's sessions server-side) starts receiving
  // 401s on every session-scoped endpoint. The shell's notification-feed
  // poll is a session-scoped heartbeat (60s) — it detects the condition:
  //   · envelope code SCHOOL_SUSPENDED (403, propagated by the API error
  //     envelope) → the explicit suspension message;
  //   · repeated 401s (poll + a confirmation probe on /api/auth/me) →
  //     the honest generic "session has ended" message.
  // Either way: one dismissible amber banner, then the standard signOut()
  // flow after a short delay.
  const [sessionGuard, setSessionGuard] = useState<'suspended' | 'ended' | null>(null)
  const [guardDismissed, setGuardDismissed] = useState(false)
  const unauthorizedStreakRef = useRef(0)
  const { user } = useAuth()
  // ARCH-RESET-2c — school identity for the SIDEBAR header (same source as
  // the footer line below: server session school → school-settings
  // identity cascade → neutral fallback).
  const shellSchoolName = useShellSchoolName() || 'School'
  void roleLabel
  // SS-1 — server identity (avatar / session context) for the shell + all
  // account surfaces. One fetch per mount; settings refreshes it after
  // avatar/password changes.
  const meRefresh = useCurrentUser((s) => s.refresh)
  const me = useCurrentUser((s) => s.me)
  useEffect(() => { void meRefresh() }, [meRefresh])

  // Wire notification bell to the real DB-backed feed (unread messages + announcements).
  // Polls every 60s. A successful sync is 'live' even when the feed is EMPTY
  // (super admin intentionally has no personal inbox) — no mock fallback.
  useEffect(() => {
    let cancelled = false
    const load = async () => {
      try {
        const r = await fetch('/api/notifications-feed', { cache: 'no-store' })
        if (!r.ok) {
          // Session guard (PHASE 7.5-D) — see the state declaration above.
          // The API error envelope carries the canonical `code`.
          let code: string | null = null
          try {
            code = ((await r.json()) as { code?: string } | null)?.code ?? null
          } catch {
            /* non-JSON error body — treated as a plain failure below */
          }
          if (code === 'SCHOOL_SUSPENDED') {
            if (!cancelled) setSessionGuard('suspended')
          } else if (r.status === 401) {
            unauthorizedStreakRef.current += 1
            if (unauthorizedStreakRef.current >= 2) {
              if (!cancelled) setSessionGuard('ended')
            } else {
              // Confirmation probe — one extra session-scoped request. A
              // dead session answers 401 again immediately; a transient
              // blip recovers on the next poll.
              try {
                const probe = await fetch('/api/auth/me', { cache: 'no-store' })
                if (probe.status === 401 && !cancelled) setSessionGuard('ended')
              } catch {
                /* network error — not a session verdict */
              }
            }
          }
          if (!cancelled) setNotifSource('error')
          return
        }
        if (!r.headers.get('content-type')?.includes('application/json')) {
          if (!cancelled) setNotifSource('error')
          return
        }
        // A healthy response resets the 401 streak.
        unauthorizedStreakRef.current = 0
        const j = await r.json().catch(() => null)
        // API wraps payloads as { ok, data } — unwrap defensively
        const payload = j && typeof j === 'object' && 'data' in j ? (j as { data?: { feed?: unknown[] } }).data : j
        const feedArr = payload && Array.isArray(payload.feed) ? payload.feed : []
        if (cancelled) return
        const mapped: NotificationItem[] = feedArr.map((f: { id: string; type?: string; title?: string; description?: string; timestamp?: string; read?: boolean }) => ({
          id: f.id,
          type: f.type,
          title: f.title,
          description: f.description,
          time: formatRelativeTime(f.timestamp),
          unread: f.read === false, // respect persisted read state from the API
        }))
        setNotifList(mapped)
        setNotifSource('live')
      } catch {
        if (!cancelled) setNotifSource('error')
      }
    }
    load()
    const timer = setInterval(load, 60_000)
    return () => { cancelled = true; clearInterval(timer) }
  }, [])

  // PHASE 7.5-D — once the guard trips, run the standard sign-out flow
  // after a short delay (time to read the banner). Dismissing the banner
  // hides the notice but does NOT cancel the sign-out — the session is
  // gone either way; the flow routes through the single signOut() path
  // (server revocation + client reset, shared with the profile dropdown).
  useEffect(() => {
    if (!sessionGuard) return
    const t = window.setTimeout(() => { void signOut() }, 6000)
    return () => { window.clearTimeout(t) }
  }, [sessionGuard])

  // ─── Real-time event stream — PHASE 8B mode-aware transport ───
  // Resolves the viewer's school scope + DB user id from the server session
  // (SS-1: the current-user store — shared with Settings/avatar surfaces),
  // then asks /api/realtime/config ONCE (identity-keyed, 60s TTL) which
  // transport to use:
  //   · 'supabase' (default, Vercel/serverless) — the Supabase Realtime
  //     broadcast bridge (src/lib/realtime/client.ts): stateless REST
  //     publishes server-side, capability channels issued per identity.
  //   · 'event-stream' (DEV-ONLY fallback) — the Phase-8A socket.io
  //     mini-service :3003 via the gateway, code path unchanged.
  //   · 'disabled' — no live stream (every polling surface still works).
  // Frame DISPATCH is byte-identical across transports: one shared
  // handleStreamEvent closure below (scope filter → bell item → live-feed
  // ring → toast) — the handlers just receive frames from the bridge
  // instead of socket.io. School-scoped roles only see events for their
  // own school (channel scoping AND the frame filter); direct messages
  // are only surfaced to their addressee (recipientId filter).
  const streamScopeRef = useRef<string | null | undefined>(undefined) // undefined = resolving
  const streamUserIdRef = useRef<string | null>(null)

  useEffect(() => {
    // Wait for the server identity BEFORE connecting: the school scope
    // filter depends on it (connecting early would briefly accept events
    // from every school). me === null while resolving → no stream yet.
    if (!user || !me) return
    let _cancelled = false
    let socket: ReturnType<typeof io> | null = null
    let bridge: RealtimeBridgeHandle | null = null

    streamUserIdRef.current = me.id
    streamScopeRef.current = me.schoolId ?? null

    // The ONE frame consumer — the exact Phase-8A socket dispatch
    // (scope filter → notification item → live-feed ring → toast),
    // now shared by both transports.
    const handleStreamEvent = (evt: StreamEvent) => {
      // Scope filter — super admins see the whole platform
      const scope = streamScopeRef.current
      if (scope && evt.schoolId && evt.schoolId !== scope) return

      const isPayment = evt.kind === 'payment'
      const isMessage = evt.kind === 'message'
      const isTimetable = evt.kind === 'timetable'
      // Direct messages are addressed to one user — only the addressee's
      // bell/toast shows them (others in the school skip the frame).
      if (isMessage && evt.recipientId && evt.recipientId !== streamUserIdRef.current) return

      const item: NotificationItem = {
        id: `stream-${evt.kind}-${evt.at}-${Math.random().toString(36).slice(2, 7)}`,
        type: isPayment ? 'PAYMENT' : isMessage ? 'MESSAGE' : isTimetable ? 'TIMETABLE' : 'ANNOUNCEMENT',
        title: isPayment ? 'Fee payment received' : isTimetable ? 'Timetable updated' : evt.title,
        description: isPayment && evt.amount
          ? `${evt.detail} · ${formatINR(evt.amount)} via ${STREAM_METHOD_LABELS[(evt.method || '').toUpperCase()] ?? evt.method ?? '—'}`
          : evt.detail,
        time: 'just now',
        timestamp: evt.at,
        unread: true,
      }
      setNotifList((prev) => [item, ...prev].slice(0, 30))

      // Mirror the same frame into the live-feed ring so dashboard
      // surfaces (principal Live Activity ticker) can render it without
      // opening a second connection. `timetable` frames bump
      // timetableVersion inside the store (live-refresh signal).
      useLiveFeedStore.getState().push({
        kind: evt.kind,
        title: item.title ?? evt.title,
        detail: item.description ?? evt.detail,
        amount: evt.amount,
        method: evt.method,
        at: evt.at,
      })

      // Premium live toast — accent stripe + icon chip + LIVE pill
      toast.custom(
        (t) => (
          <div
            className={cn(
              'relative overflow-hidden w-[min(21rem,calc(100vw-2rem))] flex items-start gap-3 rounded-xl border bg-card/95 backdrop-blur p-3 pl-4 shadow-premium-lg transition-opacity',
              isPayment ? 'border-teal-500/30' : isMessage ? 'border-sky-500/30' : isTimetable ? 'border-amber-500/40' : 'border-violet-500/30',
              t ? 'opacity-100' : 'opacity-0'
            )}
          >
            <span className={cn('absolute left-0 top-0 bottom-0 w-1', isPayment ? 'bg-teal-600' : isMessage ? 'bg-sky-500' : isTimetable ? 'bg-amber-500' : 'bg-violet-500')} />
            <span className={cn(
              'flex h-8 w-8 shrink-0 items-center justify-center rounded-lg',
              isPayment
                ? 'bg-teal-500/15 text-teal-700 dark:text-teal-400'
                : isMessage
                  ? 'bg-sky-500/15 text-sky-600 dark:text-sky-400'
                  : isTimetable
                    ? 'bg-amber-500/15 text-amber-600 dark:text-amber-400'
                    : 'bg-violet-500/15 text-violet-600 dark:text-violet-400'
            )}>
              {isPayment ? <span className="font-bold text-xs">₹</span> : isMessage ? <Mail className="h-4 w-4" /> : isTimetable ? <CalendarCheck className="h-4 w-4" /> : <Megaphone className="h-4 w-4" />}
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <p className="text-xs font-bold text-foreground truncate">{item.title}</p>
                <span className="flex items-center gap-1 rounded-full bg-teal-500/15 px-1.5 py-0.5 text-[9px] font-black uppercase tracking-wider text-teal-700 dark:text-teal-400 shrink-0">
                  <Radio className="h-2 w-2 animate-pulse" aria-hidden="true" /> Live
                </span>
              </div>
              <p className="text-[11px] text-muted-foreground mt-0.5 line-clamp-2">{item.description}</p>
            </div>
          </div>
        ),
        { duration: 5000 }
      )
    }

    // Transport decision comes from the same config fetch the bridge uses
    // (never throws — failures answer 'disabled'; realtime is optional).
    void getRealtimeConfig(user.id)
      .then((cfg) => {
        if (_cancelled) return
        const channels = cfg.channels
        if (cfg.mode === 'supabase' && cfg.url && cfg.anonKey && channels && channels.length > 0) {
          bridge = startRealtimeBridge({
            url: cfg.url,
            anonKey: cfg.anonKey,
            channels,
            onFrame: handleStreamEvent,
            onStatus: (live) => {
              setStreamLive(live)
              useLiveFeedStore.getState().setConnected(live)
            },
          })
          return
        }
        if (cfg.mode !== 'event-stream') return // disabled / failed config → no live stream
        // DEV-ONLY fallback — the legacy socket.io path, verbatim.
        socket = io('/?XTransformPort=3003', {
          transports: ['websocket', 'polling'],
          reconnection: true,
          reconnectionAttempts: 8,
          reconnectionDelay: 1500,
          timeout: 10000,
          // Phase 1 — the stream service AUTHENTICATES the handshake: present
          // the dev-preview bearer token (the first-party cookie flows
          // automatically on same-origin requests). No valid session → the
          // server refuses the connection.
          auth: { token: readSessionToken() ?? undefined },
        })
        socket.on('connect', () => { setStreamLive(true); useLiveFeedStore.getState().setConnected(true) })
        socket.on('disconnect', () => { setStreamLive(false); useLiveFeedStore.getState().setConnected(false) })
        socket.on('connect_error', () => { setStreamLive(false); useLiveFeedStore.getState().setConnected(false) })
        socket.on('school-event', handleStreamEvent)
      })
      .catch(() => {
        /* config fetch failure → no stream (polling covers every surface) */
      })

    return () => {
      _cancelled = true
      // Logout / tenant-switch cleanup — same teardown discipline the
      // socket path always had: whichever transport started, stop it.
      if (bridge) stopRealtimeBridge(bridge)
      bridge = null
      socket?.close()
      socket = null
    }
    // me identity fields (not the object) — avoids reconnect churn when the
    // store refreshes for avatar/session updates.
  }, [user?.id, me?.id, me?.schoolId])

  const { mode, select } = useSchoolMode(modeStorageKey(role, me?.schoolId, me?.id))
  const groups = useMemo(() => schoolNavigation(role, mode, allowedGroups), [allowedGroups, mode, role])
  const flatItems = useMemo(() => groups.flatMap((g) => g.items), [groups])
  const activeItem = flatItems.find((i) => i.key === activeKey) ??
    allowedGroups.flatMap(group => group.items).find(item => item.key === activeKey)
  const lite = mode === 'lite'
  const hasDashboard = flatItems.some(item => item.key === 'dashboard')
  const contentRef = useRef<HTMLDivElement>(null)
  function changeMode(next: SchoolMode) {
    if (mode === next) return
    select(next)
    if (next === 'lite') {
      const essentials = schoolNavigation(role, next, allowedGroups)
      if (hasDashboard && !essentials.some(group => group.items.some(item => item.key === activeKey))) {
        onNavigate('dashboard')
      }
    }
    contentRef.current?.scrollTo(0, 0)
  }
  const liteHome = lite && hasDashboard ? (
    <LiteHome items={flatItems} name={me?.name} navigate={onNavigate} expand={() => changeMode('advanced')} />
  ) : null
  const unreadCount = notifList.filter((n) => n.unread).length

  // For principal role, also count live alerts in the bell badge
  const liveAlertCount = useLiveAlerts((s) => s.alerts.length)
  const totalBadgeCount = role === 'principal' ? unreadCount + liveAlertCount : unreadCount

  // ⌘K / Ctrl+K to open command palette
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setCmdOpen((o) => !o)
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [])

  // A11y — Escape closes the mobile navigation drawer and returns focus to
  // the hamburger trigger (the drawer's own contents stay keyboard-focusable
  // while open: <main> is inert while the drawer overlays it, below). The
  // focus restore is deferred one frame so it happens AFTER React removes
  // the inert attribute (focusing an element inside an inert subtree is a
  // silent no-op).
  useEffect(() => {
    if (!mobileOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMobileOpen(false)
        requestAnimationFrame(() => requestAnimationFrame(() => menuBtnRef.current?.focus()))
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [mobileOpen])

  // A11y — Escape closes the profile dropdown (it previously only closed
  // via its backdrop click, which keyboard users could not reach).
  useEffect(() => {
    if (!profileOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setProfileOpen(false)
        profileBtnRef.current?.focus()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [profileOpen])

  const persistRead = (id: string, type?: string) => {
    // Fire-and-forget persistence for live-feed items
    fetch('/api/notifications-feed', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, type }),
    }).catch(() => {})
  }

  const handleMarkAllRead = () => {
    if (notifSource === 'live') {
      notifList.filter((n) => n.unread).forEach((n) => persistRead(n.id, n.type))
    }
    setNotifList((prev) => prev.map((n) => ({ ...n, unread: false })))
  }

  const handleNotificationClick = (id: string) => {
    const target = notifList.find((n) => n.id === id)
    if (target && notifSource === 'live') persistRead(id, target.type)
    setNotifList((prev) =>
      prev.map((n) => (n.id === id ? { ...n, unread: false } : n))
    )
    setNotifOpen(false)
    // Tour-application announcements deep-link students straight to the form
    // (Applications & Forms) instead of the generic Communication module.
    const isTourAnnouncement =
      !!target?.title && /— applications open$/i.test(target.title.trim())
    if (role === 'student' && isTourAnnouncement) {
      onNavigate('applications')
      return
    }
    // Students have no 'communication' module — route their bell to the
    // dedicated student Notifications module (was a dead-end key).
    if (role === 'student') {
      onNavigate('notifications')
      return
    }
    onNavigate('communication')
  }

  const bellLabel = `Notifications${totalBadgeCount > 0 ? `, ${totalBadgeCount > 9 ? '9+' : totalBadgeCount} unread` : ''}${streamLive ? ' — live event stream connected' : ''}`

  const shell = (
    <div className="flex h-screen w-full overflow-hidden bg-background text-foreground">
      {/* A11y — skip link: first tabbable element in the shell; jumps over
          the ~24 sidebar controls straight to the module content. Hidden by
          an off-screen translate (not sr-only — not-sr-only's position:static
          fights focus:fixed) and slides into view when focused. Inert while
          the mobile drawer is open so the drawer's focus trap stays sealed
          (focusing inert <main> would be a silent no-op anyway). */}
      <a
        href="#main-content"
        inert={mobileOpen}
        className="fixed left-4 top-4 z-[200] -translate-y-24 rounded-lg bg-primary px-4 py-2.5 text-sm font-semibold text-primary-foreground shadow-lg outline-none transition-transform duration-150 focus:translate-y-0"
      >
        Skip to main content
      </a>

      {/* Sidebar Overlay */}
      <AnimatePresence>
        {mobileOpen && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => setMobileOpen(false)}
            className="fixed inset-0 z-40 bg-black/40 backdrop-blur-sm lg:hidden"
          />
        )}
      </AnimatePresence>

      {/* Student Role gets its OWN rebuilt sidebar (personal workspace
          structure); other roles keep the shared one. */}
      {role === 'student' ? (
        <StudentSidebar
          collapsed={collapsed}
          setCollapsed={setCollapsed}
          mobileOpen={mobileOpen}
          setMobileOpen={setMobileOpen}
          cmdOpen={cmdOpen}
          setCmdOpen={setCmdOpen}
          groups={groups}
          activeKey={activeKey}
          onNavigate={onNavigate}
        />
      ) : (
        <SidebarAside
          collapsed={collapsed}
          setCollapsed={setCollapsed}
          mobileOpen={mobileOpen}
          setMobileOpen={setMobileOpen}
          cmdOpen={cmdOpen}
          setCmdOpen={setCmdOpen}
          groups={groups}
          activeKey={activeKey}
          onNavigate={onNavigate}
          role={role}
          schoolName={shellSchoolName}
          roleLabel={ROLE_LABELS[role] ?? role}
        />
      )}

      {/* Main Content Area — inert while the mobile drawer overlays it so
          Tab/character focus stays inside the drawer (A11y focus trap). */}
      <main
        id="main-content"
        inert={mobileOpen}
        className="flex-1 flex flex-col min-w-0 bg-background overflow-hidden"
      >
        {/* Header */}
        <header className="h-16 bg-white border-b border-slate-200 flex items-center justify-between gap-1 px-2 sm:px-6 lg:px-8 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <button
              ref={menuBtnRef}
              onClick={() => setMobileOpen(true)}
              aria-label="Open navigation menu"
              aria-expanded={mobileOpen}
              aria-controls="app-sidebar"
              className="lg:hidden flex h-10 w-10 items-center justify-center rounded-lg text-slate-500 hover:text-slate-900 shrink-0 hover:bg-slate-100 focus-ring transition-colors"
            >
              <Menu className="h-5 w-5" aria-hidden="true" />
            </button>
            <h1 className="sr-only sm:not-sr-only sm:truncate sm:text-base sm:font-semibold sm:text-slate-900">
              {activeItem?.label ?? 'Dashboard'}
            </h1>
          </div>

          <div className="flex shrink-0 items-center gap-0.5 sm:gap-3 lg:gap-4">
            <ModePicker mode={mode} onChange={changeMode} />
            {!lite && quickAction && (
              <button
                onClick={quickAction.onClick}
                className="hidden sm:flex items-center gap-2 bg-primary hover:bg-primary/90 text-primary-foreground px-4 py-2 rounded-lg text-xs font-semibold shadow-xs transition-colors"
              >
                {quickAction.icon ?? <Plus className="h-4 w-4" />}
                {quickAction.label}
              </button>
            )}

            {/* Theme Toggle */}
            <ThemeToggle />

            {/* Notifications */}
            <div className="relative">
              <button
                onClick={() => setNotifOpen((o) => !o)}
                aria-label={bellLabel}
                aria-expanded={notifOpen}
                className="relative flex h-10 w-10 items-center justify-center rounded-lg text-muted-foreground hover:text-foreground transition-colors cursor-pointer focus-ring"
              >
                <Bell className="h-5 w-5" aria-hidden="true" />
                {/* realtime stream indicator — subtle teal pulsing dot bottom-right */}
                {streamLive && (
                  <span
                    className="absolute bottom-0.5 right-0.5 flex h-2 w-2"
                    title="Live event stream connected"
                    aria-hidden="true"
                  >
                    <span className="absolute inline-flex h-full w-full rounded-full bg-teal-400 opacity-60 animate-ping" />
                    <span className="relative inline-flex rounded-full h-2 w-2 bg-teal-600 ring-1 ring-white" />
                  </span>
                )}
                {totalBadgeCount > 0 && (
                  <span
                    aria-hidden="true"
                    className={cn(
                      'absolute -top-1 -right-1 min-w-4 h-4 px-1 rounded-full border-2 border-card flex items-center justify-center text-[10px] font-bold text-white',
                      role === 'principal' && liveAlertCount > 0 ? 'bg-red-600 animate-pulse' : 'bg-red-600'
                    )}
                  >
                    {totalBadgeCount > 9 ? '9+' : totalBadgeCount}
                  </span>
                )}
              </button>

              <NotificationsDropdown
                open={notifOpen}
                onClose={() => setNotifOpen(false)}
                notifList={notifList}
                onMarkAllRead={handleMarkAllRead}
                onNotificationClick={handleNotificationClick}
                onNavigateDashboard={() => { setNotifOpen(false); onNavigate('dashboard') }}
                role={role}
                liveAlertCount={liveAlertCount}
                totalBadgeCount={totalBadgeCount}
                unreadCount={unreadCount}
                source={notifSource}
              >
                {/* realtime stream status — shown for every role when connected */}
                {streamLive && (
                  <div className="mx-1 mb-2 rounded-lg border border-teal-500/25 bg-teal-500/5 px-2.5 py-2">
                    <p className="text-[10px] font-bold text-teal-700 dark:text-teal-400 flex items-center gap-1.5">
                      <span className="relative flex h-2 w-2">
                        <span className="absolute inline-flex h-full w-full rounded-full bg-teal-400 opacity-60 animate-ping" />
                        <span className="relative inline-flex rounded-full h-2 w-2 bg-teal-600" />
                      </span>
                      Live event stream connected
                    </p>
                    <p className="text-[10px] text-muted-foreground mt-0.5 leading-snug">
                      Payments & announcements from your school arrive instantly — no refresh needed.
                    </p>
                  </div>
                )}
              </NotificationsDropdown>
            </div>

            {/* User Profile Dropdown */}
            <div className="relative">
              <ProfileDropdownTrigger
                user={user}
                open={profileOpen}
                onToggle={() => { setProfileOpen((o) => !o); setNotifOpen(false) }}
                buttonRef={profileBtnRef}
              />
              <ProfileDropdown
                open={profileOpen}
                onClose={() => setProfileOpen(false)}
                user={user}
                role={role}
                onNavigateSettings={() => { onNavigate('settings'); setProfileOpen(false) }}
                onLogout={() => { setProfileOpen(false); void signOut() }}
              />
            </div>
          </div>
        </header>

        {/* Page Content — flex column so the footer pins to the bottom of
            the viewport on short pages (mt-auto) and is pushed down
            naturally when content is taller than one screen. */}
        <div ref={contentRef} className="flex-1 overflow-y-auto p-4 sm:p-6 lg:p-8 custom-scrollbar flex flex-col [&>*]:min-w-0">
          <div aria-hidden="true" className="mb-3 text-base font-semibold sm:hidden">{activeItem?.label ?? 'Dashboard'}</div>
          {/* PHASE 7.5-D — suspended / dead-session banner (dismissible;
              sign-out proceeds after the delay above). */}
          {sessionGuard && !guardDismissed && (
            <div
              role="alert"
              className="mb-4 flex items-start gap-3 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
              <p className="min-w-0 flex-1 text-xs font-medium leading-relaxed text-amber-800 dark:text-amber-300">
                {sessionGuard === 'suspended'
                  ? "Your school's access was suspended — you'll be signed out shortly."
                  : "Your session has ended — you'll be signed out shortly."}
              </p>
              <button
                onClick={() => setGuardDismissed(true)}
                aria-label="Dismiss notice"
                className="shrink-0 rounded-md p-1 text-amber-700/70 hover:bg-amber-500/10 hover:text-amber-800 dark:text-amber-400/70 dark:hover:text-amber-300 transition-colors focus-ring"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          )}
          {children}
          {/* Sticky footer — quiet identity line (no invented status claims) */}
          <footer className="mt-auto pt-4 border-t border-slate-200 text-center text-[11px] text-slate-500 dark:text-slate-400">
            <p>
              &copy; {new Date().getFullYear()} SCHOLARIO &middot; v{APP_VERSION} &middot; {shellSchoolName}
            </p>
          </footer>
        </div>
      </main>

      <CommandPalette open={cmdOpen} onOpenChange={setCmdOpen} groups={groups} role={role} onNavigate={onNavigate} />
    </div>
  )
  return <LiteHomeContext.Provider value={liteHome}>{shell}</LiteHomeContext.Provider>
}


'use client'

import { createContext, useContext, useMemo, useState, type ReactNode } from 'react'
import { ChevronRight, Layers, LayoutGrid } from 'lucide-react'
import { cn } from '@/lib/utils'
import { readSchoolMode, type SchoolMode } from '@/lib/nav/school-mode'
import type { NavItem } from './types'

export const LiteHomeContext = createContext<ReactNode>(null)

// Replace only the expensive dashboard. Keep the shell, account warnings,
// teacher assignment prompts and dialogs mounted in both modes.
export function SchoolDashboard({ children }: { children: ReactNode }) {
  return useContext(LiteHomeContext) ?? children
}

function storedMode(key: string | null): SchoolMode {
  try {
    return key ? readSchoolMode(window.localStorage.getItem(key)) : 'advanced'
  } catch {
    return 'advanced'
  }
}

export function useSchoolMode(key: string | null) {
  const initial = useMemo(() => storedMode(key), [key])
  const [choice, setChoice] = useState<{ key: string | null; mode: SchoolMode } | null>(null)
  const mode = choice?.key === key ? choice.mode : initial
  function select(next: SchoolMode) {
    setChoice({ key, mode: next })
    if (key) {
      try { window.localStorage.setItem(key, next) } catch { /* Private browsing: keep this session's choice. */ }
    }
  }
  return { mode, select }
}

export function ModePicker({ mode, onChange }: { mode: SchoolMode; onChange: (next: SchoolMode) => void }) {
  return (
    <div role="group" aria-label="Dashboard mode" className="inline-flex shrink-0 rounded-xl border border-border bg-muted/60 p-0.5">
      {(['lite', 'advanced'] as const).map(value => {
        const lite = value === 'lite'
        const Icon = lite ? LayoutGrid : Layers
        return (
          <button key={value} type="button" aria-pressed={value === mode}
            title={lite ? 'Show daily essentials' : 'Show all available tools'}
            onClick={() => onChange(value)}
            className={cn('inline-flex min-h-8 items-center gap-1.5 rounded-[9px] px-2 text-xs font-semibold transition-colors focus-ring sm:px-3',
              mode === value ? 'bg-background text-primary shadow-sm ring-1 ring-border' : 'text-muted-foreground hover:text-foreground')}>
            <Icon className="hidden size-3.5 md:block" aria-hidden="true" />
            {lite ? 'Lite' : 'Advanced'}
          </button>
        )
      })}
    </div>
  )
}

const descriptions: Record<string, string> = {
  attendance: 'Review attendance records',
  students: 'Open the student directory',
  teachers: 'Find a staff member',
  admission: 'Review new applications',
  fees: 'Review fees and receipts',
  communication: 'Read and share updates',
  'my-timetable': 'Check your teaching schedule',
  'class-hub': 'Manage your assigned class',
  marks: 'Enter and review marks',
  timetable: 'See your class schedule',
  learning: 'Open lessons and schoolwork',
  results: 'View published marks',
  notices: 'Catch up on school updates',
}

export function LiteHome({ items, name, navigate, expand }: {
  items: NavItem[]; name?: string; navigate: (key: string) => void; expand: () => void
}) {
  const firstName = name?.trim().split(/\s+/)[0]
  return (
    <section aria-label="Daily essentials" className="mx-auto w-full max-w-4xl py-2 sm:py-6">
      <p className="text-xs font-medium text-muted-foreground">
        {new Intl.DateTimeFormat('en-IN', { weekday: 'long', day: 'numeric', month: 'long' }).format(new Date())}
      </p>
      <h2 className="mt-1 break-words text-2xl font-semibold tracking-tight sm:text-3xl">
        {firstName ? 'Hello, ' + firstName : 'Your essentials'}
      </h2>
      <div className="mt-5 grid gap-3 sm:grid-cols-2 lg:gap-4">
        {items.filter(item => item.key !== 'dashboard').map(item => (
          <button type="button" key={item.key} onClick={() => navigate(item.key)}
            className="group flex min-h-20 items-center gap-3 rounded-2xl border border-border bg-card p-4 text-left text-card-foreground shadow-sm transition-colors hover:border-primary/50 focus-ring sm:min-h-24 sm:p-5">
            <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-primary/10 text-primary [&_svg]:size-5" aria-hidden="true">{item.icon}</span>
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-semibold sm:text-base">{item.label}</span>
              <span className="mt-0.5 block text-xs text-muted-foreground">{descriptions[item.key]}</span>
            </span>
            {!!item.badge && item.badge > 0 && <span className="rounded-full bg-primary px-2 py-0.5 text-xs text-primary-foreground">{item.badge}</span>}
            <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground group-hover:text-primary" />
          </button>
        ))}
      </div>
      <div className="mt-5 flex flex-wrap items-center justify-center gap-x-2 text-sm text-muted-foreground">
        Need more tools?
        <button type="button" className="rounded py-2 font-medium text-primary hover:underline focus-ring" onClick={expand}>Switch to Advanced</button>
      </div>
    </section>
  )
}

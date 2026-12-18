import type { NavGroup, ShellProps } from '@/components/shell/app-shell/types'

type SchoolRole = ShellProps['role']
export type SchoolMode = 'lite' | 'advanced'

// Ordered shortcuts, never permission grants. The panels have already applied
// school, feature, role, employment and class-assignment restrictions.
const essentials = {
  principal: ['dashboard', 'attendance', 'students', 'teachers', 'admission', 'fees', 'communication'],
  teacher: ['dashboard', 'my-timetable', 'attendance', 'marks', 'students', 'class-hub', 'communication'],
  student: ['dashboard', 'timetable', 'learning', 'attendance', 'results', 'notices', 'fees'],
} satisfies Record<SchoolRole, string[]>

export function schoolNavigation(role: SchoolRole, mode: SchoolMode, allowed: NavGroup[]): NavGroup[] {
  if (mode === 'advanced') return allowed
  const items = new Map(allowed.flatMap(group => group.items.map(item => [item.key, item] as const)))
  // A relieved teacher has only personal records. Preserve that restricted menu.
  if (!items.has('dashboard')) return allowed
  const visible = essentials[role].flatMap(key => {
    const item = items.get(key)
    return item ? [item] : []
  })
  return [{ label: 'Essentials', items: visible }]
}

export function modeStorageKey(role: SchoolRole, schoolId?: string | null, userId?: string | null) {
  if (!schoolId || !userId) return null
  return 'scholario:mode:v1:' + JSON.stringify([schoolId, userId, role])
}

export function readSchoolMode(value: string | null): SchoolMode {
  return value === 'lite' ? 'lite' : 'advanced'
}

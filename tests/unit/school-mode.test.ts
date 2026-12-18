import { describe, expect, test } from 'bun:test'
import { modeStorageKey, readSchoolMode, schoolNavigation } from '../../src/lib/nav/school-mode'
import type { NavGroup } from '../../src/components/shell/app-shell/types'

function menu(...keys: string[]): NavGroup[] {
  return [{ label: 'Test', items: keys.map(key => ({ key, label: key, icon: null, badge: 3 })) }]
}

describe('school dashboard mode', () => {
  const allowed = menu('dashboard', 'library', 'admission', 'teachers', 'timetable', 'learning', 'students',
    'attendance', 'fees', 'marks', 'results', 'class-hub', 'notices', 'my-timetable', 'communication', 'growth')
  for (const role of ['principal', 'teacher', 'student'] as const) {
    test(role + ' keeps its existing Advanced navigation and badges', () => {
      expect(schoolNavigation(role, 'advanced', allowed)).toBe(allowed)
      const lite = schoolNavigation(role, 'lite', allowed)
      expect(lite).toHaveLength(1)
      expect(lite[0].items[0]).toBe(allowed[0].items[0])
      expect(lite[0].items.map(i => i.key)).toEqual({
        principal: ['dashboard', 'attendance', 'students', 'teachers', 'admission', 'fees', 'communication'],
        teacher: ['dashboard', 'my-timetable', 'attendance', 'marks', 'students', 'class-hub', 'communication'],
        student: ['dashboard', 'timetable', 'learning', 'attendance', 'results', 'notices', 'fees'],
      }[role])
    })
    test(role + ' cannot regain a disabled feature through Lite', () => {
      expect(schoolNavigation(role, 'lite', menu('dashboard', 'library'))[0].items.map(i => i.key)).toEqual(['dashboard'])
      expect(schoolNavigation(role, 'lite', [])).toEqual([])
    })
  }
  test('relieved staff only keep the restricted personal menu', () => {
    const restricted = menu('profile', 'payroll')
    expect(schoolNavigation('teacher', 'lite', restricted)).toBe(restricted)
  })
  test('preferences are scoped to the current school, identity and role', () => {
    const keys = new Set([modeStorageKey('student', 'a', '1'), modeStorageKey('student', 'b', '1'),
      modeStorageKey('student', 'a', '2'), modeStorageKey('teacher', 'a', '1')])
    expect(keys.size).toBe(4)
    expect(modeStorageKey('student', null, '1')).toBeNull()
    expect(modeStorageKey('student', 'a', '')).toBeNull()
    expect(readSchoolMode('lite')).toBe('lite')
    expect(readSchoolMode(null)).toBe('advanced')
    expect(readSchoolMode('invalid')).toBe('advanced')
  })
})

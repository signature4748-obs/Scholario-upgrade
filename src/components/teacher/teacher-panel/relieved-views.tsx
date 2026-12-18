'use client'

import { Badge } from '@/components/ui/badge'
import type { TeacherRecord } from '@/lib/store/teachers-store'

interface RelievedViewsProps {
  active: string
  currentTeacher: TeacherRecord
  isRelieved: boolean
}

/**
 * Relieved-staff surfaces. The `payroll` key never reaches this component
 * (teacher-panel renders MySalaryModule for it first) — the former legacy
 * breakdown view here was unreachable and violated the simple-payroll
 * model, so it is gone.
 */
export function RelievedViews({ active, currentTeacher, isRelieved }: RelievedViewsProps) {
  if (active === 'profile') {
    return (
      <div className="space-y-4">
        {isRelieved && (
          <div className="p-4 rounded-xl border border-amber-300 bg-amber-50 dark:bg-amber-950/30 text-xs text-amber-900 dark:text-amber-200">
            <strong>Restricted Access Mode:</strong> Relieved staff access is strictly limited to your profile and payroll records.
          </div>
        )}
        <div className="p-6 rounded-2xl border border-border bg-card/60 space-y-4">
          <div className="flex items-center justify-between border-b pb-4">
            <div>
              <h3 className="font-bold text-lg">{currentTeacher.name}</h3>
              <p className="text-xs text-muted-foreground">{currentTeacher.designation} · {currentTeacher.department}</p>
            </div>
            <Badge variant="outline" className="text-xs">{currentTeacher.status}</Badge>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 text-xs">
            <div><span className="text-muted-foreground">Employee ID:</span> <strong className="block font-mono">{currentTeacher.employeeId}</strong></div>
            <div><span className="text-muted-foreground">Date of Joining:</span> <strong className="block">{currentTeacher.joiningDate}</strong></div>
            <div><span className="text-muted-foreground">Phone:</span> <strong className="block">{currentTeacher.phone}</strong></div>
            <div><span className="text-muted-foreground">Email:</span> <strong className="block">{currentTeacher.email}</strong></div>
            <div><span className="text-muted-foreground">Current Address:</span> <strong className="block">{currentTeacher.currentAddress}</strong></div>
          </div>
        </div>
      </div>
    )
  }

  return null
}

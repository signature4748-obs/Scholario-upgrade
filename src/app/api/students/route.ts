import { NextRequest } from 'next/server'
import { db, trackedTransaction } from '@/lib/db'
import { hashPassword } from '@/lib/auth'
import { withUser, schoolScoped } from '@/lib/api'
import { resolveProvisionedPassword } from '@/lib/account-provisioning'
import { AppError, newRequestId } from '@/lib/security/errors'
import { auditEvent } from '@/lib/security/audit'

export const runtime = 'nodejs'

/**
 * REGRESSION FIX (numeric-rollNo 500): the Student model stores rollNo /
 * guardianPhone / guardianName / dob / gender / bloodGroup / address as
 * String? columns, but the JSON body naturally carries numbers (e.g.
 * `rollNo: 1`). A raw pass-through crashed Prisma's argument validation
 * (PrismaClientValidationError has no P-code → unclassifiable → 500
 * INTERNAL_ERROR) AFTER the User row was created inside the transaction —
 * the rollback was atomic (no orphan) but the admit flow was unusable for
 * any API consumer sending numeric input. The UI is unaffected (it sends
 * trimmed strings); this coercion restores the documented API contract:
 * accept scalar input, store as string-or-null, keep falsy → null.
 */
function strOrNull(value: unknown): string | null {
  if (value === undefined || value === null) return null
  const s = String(value).trim()
  return s === '' ? null : s
}

export async function GET(req: NextRequest) {
  return withUser(
    async (user) => {
      const schoolId = schoolScoped(user)
      const { searchParams } = new URL(req.url)
      const classId = searchParams.get('classId')
      const q = searchParams.get('q')
      // Teachers have a dedicated directory. Never send the office roster,
      // contact details, transport records or unrestricted queries to staff.
      if (user.role === 'TEACHER') {
        return db.student.findMany({
          where: {
            schoolId, user: { schoolId, status: 'ACTIVE' },
            ...(classId ? { classId } : {}),
            ...(q ? { OR: [{ user: { name: { contains: q, mode: 'insensitive' as const } } }, { admissionNo: { contains: q, mode: 'insensitive' as const } }] } : {}),
            class: { schoolId, OR: [
              { classTeacherId: user.id },
              { subjectAssignments: { some: { schoolId, isActive: true, teacherUserId: user.id } } },
              { timetables: { some: { schoolId, teacherUserId: user.id, subjectId: { not: null } } } },
            ] },
          },
          select: { id: true, classId: true, rollNo: true, admissionNo: true,
            class: { select: { id: true, name: true, section: true } },
            user: { select: { name: true } } },
          orderBy: { rollNo: 'asc' }, take: 200,
        })
      }
      const students = await db.student.findMany({
        where: {
          schoolId,
          ...(classId ? { classId } : {}),
          ...(q
            ? { OR: [{ user: { name: { contains: q, mode: 'insensitive' as const } } }, { admissionNo: { contains: q, mode: 'insensitive' as const } }] }
            : {}),
        },
        include: { class: true, user: { select: { name: true, email: true, phone: true } }, route: true },
        orderBy: { rollNo: 'asc' },
        take: 200,
      })
      return students
    },
    // Audit §11 — the roster (guardian contacts, addresses, routes) is
    // staff-only; the student role uses /api/student/* surfaces.
    { feature: 'people.students.read', roles: ['PRINCIPAL', 'MANAGEMENT', 'TEACHER'] },
  )
}

export async function POST(req: NextRequest) {
  return withUser(
    async (user) => {
      const schoolId = schoolScoped(user)
      const body = await req.json().catch(() => ({}))
      const name = String(body.name || '').trim()
      const email = String(body.email || '').trim().toLowerCase()
      if (!name || !email) throw new Error('Name and email are required')
      const exists = await db.user.findUnique({ where: { email } })
      // REGRESSION FIX (duplicate-email 500): a taken login email used to
      // throw a generic Error that no classifier recognized → 500.
      // Canonical status is 409 CONFLICT / EMAIL_TAKEN (same contract as
      // the admissions enrol route, which already does this).
      if (exists) {
        throw new AppError('EMAIL_TAKEN', {
          internalDetail: `students POST: email taken (user ${exists.id.slice(0, 8)}…)`,
        })
      }
      // Task 4-d (audit 3-a fix #3): NO shared hardcoded default password. A
      // supplied password must pass the Phase-1 policy; an absent one gets
      // a random 12-char temp password (surfaced once below) — or the
      // SCHOLARIO_DEFAULT_PASSWORD dev override (non-production only).
      const { password, generated } = resolveProvisionedPassword(body.password)
      // Phase 2 (audit 3-a fix #4): classId / routeId are client input —
      // a foreign-school id here would attach this school's student to
      // another tenant's Class/Route (cross-tenant FK injection). Both FKs
      // are re-verified against the CALLER's school; unknown/foreign ids
      // fail safe with 404 (no existence oracle).
      const classId = typeof body.classId === 'string' && body.classId.trim() ? body.classId.trim() : null
      const routeId = typeof body.routeId === 'string' && body.routeId.trim() ? body.routeId.trim() : null
      if (classId) {
        const cls = await db.class.findFirst({ where: { id: classId, schoolId }, select: { id: true } })
        if (!cls) {
          throw new AppError('RESOURCE_NOT_FOUND', { publicMessage: 'Class not found', internalDetail: 'students POST: classId foreign tenant' })
        }
      }
      if (routeId) {
        const route = await db.route.findFirst({ where: { id: routeId, schoolId }, select: { id: true } })
        if (!route) {
          throw new AppError('RESOURCE_NOT_FOUND', { publicMessage: 'Route not found', internalDetail: 'students POST: routeId foreign tenant' })
        }
      }
      const admNo = String(body.admissionNo || `ADM-${Date.now()}`)
      // Phase 3 — the user + student rows are created in ONE transaction
      // (copies the schools POST pattern): a failure between the two
      // previously orphaned the User row (a login with no student record).
      const s = await trackedTransaction('student-create-with-user', async (tx) => {
        const u = await tx.user.create({
          data: {
            schoolId,
            email,
            passwordHash: hashPassword(password),
            name,
            role: 'STUDENT',
            phone: body.phone || null,
            status: 'ACTIVE',
            // CREDENTIAL-RESET — every server-provisioned account starts
            // in the forced first-password-change state (the temp/
            // supplied credential is a bootstrap, never a working
            // password — enforced server-side in withUser).
            mustChangePassword: true,
          },
        })
        return tx.student.create({
          data: {
            schoolId,
            userId: u.id,
            classId,
            rollNo: strOrNull(body.rollNo),
            admissionNo: admNo,
            guardianName: strOrNull(body.guardianName),
            guardianPhone: strOrNull(body.guardianPhone),
            dob: strOrNull(body.dob),
            gender: strOrNull(body.gender),
            bloodGroup: strOrNull(body.bloodGroup),
            address: strOrNull(body.address),
            routeId,
          },
          include: { class: true, user: { select: { name: true, email: true } } },
        })
      })
      // PIH-4a (audit-trail gap) — student creation PROVISIONS LOGIN
      // CREDENTIALS: the account hand-over is an auditable security event
      // (funnel + canonical vocabulary; never the password itself).
      await auditEvent({
        schoolId,
        userId: user.id,
        action: 'ACCOUNT_CREATED',
        requestId: newRequestId(),
        detail: `Student account created (${email}, admission no ${admNo})${generated ? ' — server-generated one-time credential' : ''}`,
      }).catch(() => {})
      // Additive field: the ONE-TIME generated credential for the operator
      // to hand over (only present when the server generated it). No client
      // consumes this response today (grep-verified — the create flows are
      // API-only), so the additive field breaks nothing.
      return { ...s, ...(generated ? { tempPassword: password } : {}) }
    },
    { feature: 'people.students.manage', roles: ['PRINCIPAL', 'MANAGEMENT'] }
  )
}

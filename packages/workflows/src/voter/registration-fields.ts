/**
 * registration-fields.ts — which questions a voter's registration asks, and where each answer goes.
 *
 * The election's authority decides the questions: every `ElectionRegistrationField` row names a field,
 * the tier its answer is stored in (public, private or selective) and whether it is required. The
 * engine checks a registration against exactly those rows when an officer approves it
 * (`validateFieldPolicy`: a required field must be answered, in its own tier, under its own name). So
 * the voter's form is built from the rows (`registrationFormFields`), and the answers are placed by
 * them (`buildRegistrationTiers`), never by a fixed list.
 *
 * Fields the app knows get their own input (a name, a masked date of birth, an email or phone keyboard,
 * address lines, the party picker, the district); any other field is a plain text answer under the
 * name the authority gave it. An election with no rows has no policy to meet, so it keeps the form the
 * app always had (`DEFAULT_REGISTRATION_FIELDS`).
 */
import type { FieldRequirement, RegistrantTier } from '@votetorrent/vote-core'

/** The input a field gets. `custom` is any field the app has no dedicated input for. */
export type RegistrationFieldKind =
  | 'firstName'
  | 'lastName'
  | 'dob'
  | 'email'
  | 'phone'
  | 'addressLine1'
  | 'addressLine2'
  | 'addressLine3'
  | 'district'
  | 'party'
  | 'custom'

/** One question of the voter's registration form. */
export interface RegistrationFormField {
  /** The name the answer is stored under: the policy's own spelling (the engine matches it exactly). */
  fieldName: string
  kind: RegistrationFieldKind
  tier: RegistrantTier
  required: boolean
}

/** The policy row shape this module reads (vote-core's `ElectionRegistrationField` is assignable). */
export interface RegistrationFieldPolicyRow {
  fieldName: string
  tier: RegistrantTier | string
  requirement: FieldRequirement | string
}

/** The voter's answers. Known fields have their own key; every other field is in `extraFields` by its policy name. */
export interface RegistrationAnswers {
  firstName: string
  lastName: string
  dob: string
  email: string
  phone: string
  addressLine1: string
  addressLine2: string
  addressLine3: string
  party: string
  district?: string
  extraFields?: Readonly<Record<string, string>>
}

/** A known field name, lowercased and stripped of spaces, `_` and `-`, to its input. */
const KIND_BY_NAME: Readonly<Record<string, Exclude<RegistrationFieldKind, 'custom'>>> = {
  firstname: 'firstName',
  lastname: 'lastName',
  dob: 'dob',
  dateofbirth: 'dob',
  birthdate: 'dob',
  email: 'email',
  emailaddress: 'email',
  phone: 'phone',
  phonenumber: 'phone',
  addressline1: 'addressLine1',
  addressline2: 'addressLine2',
  addressline3: 'addressLine3',
  district: 'district',
  party: 'party',
}

/** Form order: names, contact, address, district, party, then the authority's own fields. */
const KIND_ORDER: readonly RegistrationFieldKind[] = [
  'firstName', 'lastName', 'dob', 'email', 'phone', 'addressLine1', 'addressLine2', 'addressLine3', 'district', 'party', 'custom',
]

/** The kind of a policy field name. */
export function registrationFieldKind (fieldName: string): RegistrationFieldKind {
  return KIND_BY_NAME[fieldName.toLowerCase().replace(/[\s_-]/g, '')] ?? 'custom'
}

/**
 * The form an election without registration policy gets: the questions and tiers the app has always
 * used (names public; date of birth, contact and address private; party selective).
 */
export const DEFAULT_REGISTRATION_FIELDS: readonly RegistrationFormField[] = Object.freeze([
  { fieldName: 'firstName', kind: 'firstName', tier: 'public', required: true },
  { fieldName: 'lastName', kind: 'lastName', tier: 'public', required: true },
  { fieldName: 'dob', kind: 'dob', tier: 'private', required: true },
  { fieldName: 'email', kind: 'email', tier: 'private', required: true },
  { fieldName: 'phone', kind: 'phone', tier: 'private', required: true },
  { fieldName: 'addressLine1', kind: 'addressLine1', tier: 'private', required: true },
  { fieldName: 'addressLine2', kind: 'addressLine2', tier: 'private', required: false },
  { fieldName: 'addressLine3', kind: 'addressLine3', tier: 'private', required: false },
  { fieldName: 'party', kind: 'party', tier: 'selective', required: true },
] as RegistrationFormField[])

const isTier = (tier: string): tier is RegistrantTier => tier === 'public' || tier === 'private' || tier === 'selective'

/**
 * The election's form: one question per policy row (a row with an unknown tier is skipped; two rows
 * that name the same known field keep the first), ordered names first and the authority's own fields
 * last, by name. No rows (or none usable) gives `DEFAULT_REGISTRATION_FIELDS`.
 */
export function registrationFormFields (policy: readonly RegistrationFieldPolicyRow[] | undefined): RegistrationFormField[] {
  return electionRegistrationForm(policy).fields
}

/**
 * The election's form and where it came from: `fromPolicy` is true when at least one of the
 * election's rows was usable, false when the form is `DEFAULT_REGISTRATION_FIELDS` (no rows, or
 * none usable).
 */
export function electionRegistrationForm (policy: readonly RegistrationFieldPolicyRow[] | undefined): { fields: RegistrationFormField[], fromPolicy: boolean } {
  const fields: RegistrationFormField[] = []
  const seenKinds = new Set<RegistrationFieldKind>()
  const seenCustom = new Set<string>()
  for (const row of policy ?? []) {
    if (typeof row?.fieldName !== 'string' || row.fieldName.trim() === '' || !isTier(String(row.tier))) continue
    const kind = registrationFieldKind(row.fieldName)
    if (kind === 'custom') {
      if (seenCustom.has(row.fieldName)) continue
      seenCustom.add(row.fieldName)
    } else {
      if (seenKinds.has(kind)) continue
      seenKinds.add(kind)
    }
    fields.push({ fieldName: row.fieldName, kind, tier: row.tier as RegistrantTier, required: row.requirement === 'required' })
  }
  if (fields.length === 0) return { fields: DEFAULT_REGISTRATION_FIELDS.map(field => ({ ...field })), fromPolicy: false }
  return {
    fields: fields.sort((a, b) => {
      const order = KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind)
      return order !== 0 ? order : a.fieldName.localeCompare(b.fieldName)
    }),
    fromPolicy: true
  }
}

/** The voter's answer to `field` (trimmed; '' when unanswered). */
export function registrationAnswer (field: RegistrationFormField, answers: RegistrationAnswers): string {
  const value = field.kind === 'custom'
    ? answers.extraFields?.[field.fieldName]
    : field.kind === 'district'
      ? answers.district
      : answers[field.kind]
  return typeof value === 'string' ? value.trim() : ''
}

/** The registration's three tiers, as `RegisterInit` takes them (expirations are the caller's). */
export interface RegistrationTiers {
  public: { firstName?: string, lastName?: string, district?: string, extraFields?: Record<string, string> }
  privateDetails: Array<{ name: string, value: string }>
  selectiveDetails: Array<{ name: string, value: string }>
}

/**
 * Places every answered field in its own tier under its own name. A public first name, last name or
 * district goes in its fixed column (the engine matches those case-insensitively); every other public
 * answer goes in `extraFields`. An unanswered field is left out entirely, never furnished empty: an
 * empty value would satisfy the engine's presence check for a required field.
 */
export function buildRegistrationTiers (fields: readonly RegistrationFormField[], answers: RegistrationAnswers): RegistrationTiers {
  const tiers: RegistrationTiers = { public: {}, privateDetails: [], selectiveDetails: [] }
  for (const field of fields) {
    const value = registrationAnswer(field, answers)
    if (value === '') continue
    if (field.tier === 'public') {
      if (field.kind === 'firstName') tiers.public.firstName = value
      else if (field.kind === 'lastName') tiers.public.lastName = value
      else if (field.kind === 'district') tiers.public.district = value
      else tiers.public.extraFields = { ...tiers.public.extraFields, [field.fieldName]: value }
    } else if (field.tier === 'private') {
      tiers.privateDetails.push({ name: field.fieldName, value })
    } else {
      tiers.selectiveDetails.push({ name: field.fieldName, value })
    }
  }
  return tiers
}

/** The required fields left unanswered (for a form's own check before submit). */
export function missingRequiredFields (fields: readonly RegistrationFormField[], answers: RegistrationAnswers): RegistrationFormField[] {
  return fields.filter(field => field.required && registrationAnswer(field, answers) === '')
}

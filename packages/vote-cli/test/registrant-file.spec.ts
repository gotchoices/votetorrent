// The registrant file vt `voter register` reads: the nine draft fields, plus the policy-driven district and
// extraFields (4dd94ee3: the election's ElectionRegistrationField policy decides the form).
import { expect } from 'chai'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readRegistrantFile, REGISTRANT_EXTRA_FIELDS_MAX } from '../src/verbs/voter/register.js'

describe('registrant file', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'vt-regfile-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })
  const file = (obj: unknown): string => {
    const p = join(dir, `r-${Math.random().toString(36).slice(2)}.json`)
    writeFileSync(p, JSON.stringify(obj), { mode: 0o600 })
    return p
  }
  const code = (fn: () => unknown): string => {
    try { fn(); return 'none' } catch (e) { return String((e as { code?: unknown }).code) }
  }

  it('reads the nine fields, district and extraFields keyed by the policy spelling', () => {
    const d = readRegistrantFile(file({ firstName: 'A', lastName: 'B', district: 'North 3', extraFields: { 'Ward Number': '12', Precinct: 'P-4' } })) as unknown as Record<string, unknown>
    expect(d.firstName).to.equal('A')
    expect(d.email).to.equal('')
    expect(d.district).to.equal('North 3')
    expect(d.extraFields).to.deep.equal({ 'Ward Number': '12', Precinct: 'P-4' })
  })

  it('omits district and extraFields when the file has none (the default form)', () => {
    const d = readRegistrantFile(file({ firstName: 'A', lastName: 'B' })) as unknown as Record<string, unknown>
    expect(d).to.not.have.property('district')
    expect(d).to.not.have.property('extraFields')
  })

  it('refuses an unknown key, a non-string value, an array or oversized extraFields, and a missing name', () => {
    expect(code(() => readRegistrantFile(file({ firstName: 'A', lastName: 'B', ward: '1' })))).to.equal('registrant-invalid')
    expect(code(() => readRegistrantFile(file({ firstName: 'A', lastName: 'B', district: 3 })))).to.equal('registrant-invalid')
    expect(code(() => readRegistrantFile(file({ firstName: 'A', lastName: 'B', extraFields: ['x'] })))).to.equal('registrant-invalid')
    expect(code(() => readRegistrantFile(file({ firstName: 'A', lastName: 'B', extraFields: { x: 1 } })))).to.equal('registrant-invalid')
    expect(code(() => readRegistrantFile(file({ firstName: 'A', lastName: 'B', extraFields: { '': 'v' } })))).to.equal('registrant-invalid')
    const many = Object.fromEntries(Array.from({ length: REGISTRANT_EXTRA_FIELDS_MAX + 1 }, (_, i) => [`f${i}`, 'v']))
    expect(code(() => readRegistrantFile(file({ firstName: 'A', lastName: 'B', extraFields: many })))).to.equal('registrant-invalid')
    expect(code(() => readRegistrantFile(file({ firstName: '', lastName: 'B' })))).to.equal('registrant-invalid')
  })
})

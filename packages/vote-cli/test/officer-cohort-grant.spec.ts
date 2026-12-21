// officer-cohort-grant.spec.ts — officer cohorts: `invite-officer --owner-grant` refuses every misuse before
// any engine write or approval. Send, accept and withdraw are the shared workflows' (officer-owner-grant.spec.ts).
import { expect } from 'chai'
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInviteOfficer, type OfficerGrantMintNode } from '../src/verbs/officer/invite-officer.js'
import type { OfficerAdminDeps } from '../src/verbs/officer/admin-deps.js'

function deps(): { d: OfficerAdminDeps, touched: string[] } {
  const touched: string[] = []
  const d = new Proxy({ partyId: 'test-party' } as Record<string, unknown>, {
    get: (t, k) => (k in t ? t[k as string] : (...a: unknown[]) => { touched.push(String(k)); void a; throw new Error(`touched ${String(k)}`) })
  }) as unknown as OfficerAdminDeps
  return { d, touched }
}

async function code (p: Promise<unknown>): Promise<string | undefined> {
  try { await p } catch (e) { return (e as { code?: string }).code }
  return undefined
}

const mintNode = { createOwnerGrant: async () => ({ encoded: 'g', reach: 'anywhere' }) } as unknown as OfficerGrantMintNode
const dir = join(realpathSync(mkdtempSync(join(tmpdir(), 'vt-cohort-'))), 'secrets')
mkdirSync(dir, { mode: 0o700 })
const base = { name: 'Officer B', title: 'Registrar', shareFile: join(dir, 'share.txt') }

describe('officer cohorts: owner grant beside an officer invitation', () => {
  it('invite-officer refuses a grant for an invitation without vrg', async () => {
    const { d, touched } = deps()
    expect(await code(runInviteOfficer(d, { ...base, scopes: 'rad', ownerGrant: true }, mintNode))).to.equal('grant-needs-vrg')
    expect(touched).to.deep.equal([])
  })
  it('invite-officer refuses a grant on a peer that is not a cadre owner', async () => {
    const { d, touched } = deps()
    expect(await code(runInviteOfficer(d, { ...base, scopes: 'vrg', ownerGrant: true }, null))).to.equal('not-owner')
    expect(touched).to.deep.equal([])
  })
  it('invite-officer takes --owner-grant only as a bare flag', async () => {
    const { d, touched } = deps()
    expect(await code(runInviteOfficer(d, { ...base, scopes: 'vrg', ownerGrant: 'yes' }, mintNode))).to.equal('bad-arg')
    expect(touched).to.deep.equal([])
  })
})

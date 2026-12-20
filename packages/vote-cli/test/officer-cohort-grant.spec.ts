// officer-cohort-grant.spec.ts — officer cohorts: `invite-officer --grantFile` and `accept-invite --grantFile`
// refuse every misuse before any engine write, approval or secret read.
import { expect } from 'chai'
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInviteOfficer } from '../src/verbs/officer/invite-officer.js'
import { runAcceptInvite } from '../src/verbs/officer/accept-invite.js'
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

const mintNode = { createOwnerGrant: async () => ({ encoded: 'g', reach: 'anywhere' }) }
const redeemNode = { getIdentityOwnerSigner: () => ({}), redeemOwnerGrant: async () => ({ ownerKey: 'K', alreadyOwner: false }), wireOwnKeyIfOwner: async () => true }
const dir = join(realpathSync(mkdtempSync(join(tmpdir(), 'vt-cohort-'))), 'secrets')
mkdirSync(dir, { mode: 0o700 })
const base = { name: 'Officer B', title: 'Registrar', shareFile: join(dir, 'share.txt') }

describe('officer cohorts: owner grant beside an officer invitation', () => {
  it('invite-officer refuses a grant for an invitation without vrg', async () => {
    const { d, touched } = deps()
    expect(await code(runInviteOfficer(d, { ...base, scopes: 'rad', grantFile: join(dir, 'g.txt') }, mintNode))).to.equal('grant-needs-vrg')
    expect(touched).to.deep.equal([])
  })
  it('invite-officer refuses a grant on a peer that is not a cadre owner', async () => {
    const { d, touched } = deps()
    expect(await code(runInviteOfficer(d, { ...base, scopes: 'vrg', grantFile: join(dir, 'g.txt') }, null))).to.equal('not-owner')
    expect(touched).to.deep.equal([])
  })
  it('invite-officer refuses a grant path that is not a string', async () => {
    const { d } = deps()
    expect(await code(runInviteOfficer(d, { ...base, scopes: 'vrg', grantFile: true }, mintNode))).to.equal('grant-file-invalid')
  })
  it('accept-invite redeems a grant only on an officer accept', async () => {
    for (const extra of [{ kind: 'authority' }, { kind: 'officer', decline: true }]) {
      const { d, touched } = deps()
      expect(await code(runAcceptInvite(d, { shareFile: '/tmp/x/s', grantFile: '/tmp/x/g', ...extra }, redeemNode))).to.equal('grant-needs-officer-accept')
      expect(touched).to.deep.equal([])
    }
  })
  it('accept-invite refuses a grant on a node with no owner slice', async () => {
    const { d, touched } = deps()
    expect(await code(runAcceptInvite(d, { kind: 'officer', shareFile: '/tmp/x/s', grantFile: '/tmp/x/g' }, null))).to.equal('not-owner-capable')
    expect(touched).to.deep.equal([])
  })
})

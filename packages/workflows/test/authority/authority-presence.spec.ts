import { expect } from 'chai'
import {
  anyPeerPresent,
  authorityPresenceFor,
  connectedPeerIds,
  loadServedAuthorities,
  officerAuthoritiesWithScope,
  ownPeerId,
  peerPresence,
  setServingAuthority,
  enableAutomaticDeviceApprovals
} from '../../src/authority/authority-presence.js'
import { loadDeviceRequestTasks } from '../../src/authority/device-request-tasks.js'

const node = (self: string | undefined, connected: string[]) => ({
  peerId: self === undefined ? undefined : { toString: () => self },
  getControlNode: () => ({ getConnections: () => connected.map((p) => ({ remotePeer: { toString: () => p } })) })
})

const authorities = [
  { id: 'a-cap', name: 'County' },
  { id: 'a-vrg', name: 'State' },
  { id: 'a-broken', name: 'City' }
]
const officersOf: Record<string, Array<{ userId: string, scopes: string[] }>> = {
  'a-cap': [{ userId: 'me', scopes: ['cap', 'mel'] }],
  'a-vrg': [{ userId: 'me', scopes: ['vrg'] }, { userId: 'other', scopes: ['cap'] }]
}
const network = {
  getAuthoritiesByName: async () => ({ buffer: authorities }),
  openAuthority: async (id: string) => ({
    getAdminDetails: async () => {
      if (id === 'a-broken') throw new Error('roster unreadable')
      return { admin: { officers: officersOf[id] ?? [] } }
    }
  })
} as never

describe('authority presence (shared with the Authority app)', () => {
  it('reads this node\'s peer id and live connections without throwing', () => {
    expect(ownPeerId(node('self', []))).to.equal('self')
    expect(ownPeerId(null)).to.equal(undefined)
    expect(ownPeerId({ peerId: '' })).to.equal(undefined)
    expect([...connectedPeerIds(node('self', ['p1', 'p2']))]).to.deep.equal(['p1', 'p2'])
    expect(connectedPeerIds({ getControlNode: () => { throw new Error('stopped') } }).size).to.equal(0)
    expect(connectedPeerIds(undefined).size).to.equal(0)
  })

  it('classifies each listed peer and what the notice says', () => {
    const n = node('self', ['p1'])
    expect(peerPresence(n, ['self', 'p1', 'p2'])).to.deep.equal({ self: 'this-phone', p1: 'reachable', p2: 'unreachable' })
    expect(anyPeerPresent({})).to.equal(false)
    expect(authorityPresenceFor(n, undefined)).to.equal('unknown')
    expect(authorityPresenceFor(n, [])).to.equal('none-listed')
    expect(authorityPresenceFor(n, ['p2'])).to.equal('none-reachable')
    expect(authorityPresenceFor(n, ['p2', 'p1'])).to.equal('present')
    expect(authorityPresenceFor(n, ['self'])).to.equal('present')
  })

  it('lists only the authorities where the user holds the scope; an unreadable roster contributes nothing', async () => {
    expect(await officerAuthoritiesWithScope(network, 'me', 'cap')).to.deep.equal([{ id: 'a-cap', name: 'County' }])
    expect(await officerAuthoritiesWithScope(network, 'me', 'vrg')).to.deep.equal([{ id: 'a-vrg', name: 'State' }])
    expect(await officerAuthoritiesWithScope(network, 'nobody', 'cap')).to.deep.equal([])
    const broken = { getAuthoritiesByName: async () => { throw new Error('offline') } } as never
    expect(await officerAuthoritiesWithScope(broken, 'me', 'cap')).to.deep.equal([])
  })

  it('reports which cap authorities this node serves; no peer id or a failed read is not serving', async () => {
    const config = { getAuthorityPeers: async (id: string) => (id === 'a-cap' ? [{ peerId: 'self' }] : []) } as never
    expect(await loadServedAuthorities({ network, config, userId: 'me', self: 'self' })).to.deep.equal([{ id: 'a-cap', name: 'County', serving: true, approvesDeviceChanges: false }])
    expect(await loadServedAuthorities({ network, config, userId: 'me', self: undefined })).to.deep.equal([{ id: 'a-cap', name: 'County', serving: false, approvesDeviceChanges: false }])
    const failing = { getAuthorityPeers: async () => { throw new Error('read failed') } } as never
    expect(await loadServedAuthorities({ network, config: failing, userId: 'me', self: 'self' })).to.deep.equal([{ id: 'a-cap', name: 'County', serving: false, approvesDeviceChanges: false }])
  })

  it('serving is one signed add, stopping one signed remove, of this node\'s peer id', async () => {
    const calls: string[] = []
    const sign = async () => ({}) as never
    const config = {
      addAuthorityPeer: async (a: string, p: string, s: unknown) => { calls.push(`add ${a} ${p} ${s === sign}`) },
      removeAuthorityPeer: async (a: string, p: string, s: unknown) => { calls.push(`remove ${a} ${p} ${s === sign}`) }
    }
    await setServingAuthority({ config, authorityId: 'a-cap', self: 'self', serve: true, sign })
    await setServingAuthority({ config, authorityId: 'a-cap', self: 'self', serve: false, sign })
    expect(calls).to.deep.equal(['add a-cap self true', 'remove a-cap self true'])
  })

  it('schema version 5: serving with a phone key records it in the same write, and the row reports it', async () => {
    const calls: string[] = []
    const sign = async () => ({}) as never
    const config = {
      addAuthorityPeer: async () => { calls.push('add') },
      addAuthorityPeerWithKey: async (a: string, p: string, k: string) => { calls.push(`add+key ${a} ${p} ${k}`) },
      removeAuthorityPeer: async () => { calls.push('remove') },
      setAuthorityPeerKey: async (a: string, p: string, k: string) => { calls.push(`key ${a} ${p} ${k}`) },
      getAuthorityPeers: async () => [{ peerId: 'self' }],
      getAuthorityPeerKeys: async () => [{ peerId: 'self', signingKey: 'K1' }]
    }
    await setServingAuthority({ config, authorityId: 'a-cap', self: 'self', serve: true, sign, peerKey: 'K1' })
    await enableAutomaticDeviceApprovals({ config, authorityId: 'a-cap', self: 'self', peerKey: 'K2', sign })
    expect(calls).to.deep.equal(['add+key a-cap self K1', 'key a-cap self K2'])
    expect(await loadServedAuthorities({ network, config: config as never, userId: 'me', self: 'self', peerKey: 'K1' }))
      .to.deep.equal([{ id: 'a-cap', name: 'County', serving: true, approvesDeviceChanges: true }])
    expect(await loadServedAuthorities({ network, config: config as never, userId: 'me', self: 'self', peerKey: 'OTHER' }))
      .to.deep.equal([{ id: 'a-cap', name: 'County', serving: true, approvesDeviceChanges: false }])
  })
})

describe('device-request tasks (shared with the Authority app)', () => {
  const pendingOf: Record<string, Array<{ requestId: string, registrantName?: string, newDeviceKey?: string }>> = {
    'a-vrg': [{ requestId: 'r1', registrantName: 'Lovelace, Ada' }],
    'a-cap': [{ requestId: 'hidden', newDeviceKey: '02abcdef0123456789' }]
  }
  const deps = (o: { failQueue?: string, noSession?: boolean } = {}) => {
    const closed: string[] = []
    const opened: string[] = []
    return {
      closed,
      opened,
      deps: {
        getEngine: async <T>() => ({
          listPendingReassociations: async (authorityId: string) => {
            if (authorityId === o.failQueue) throw new Error('peer gone')
            return pendingOf[authorityId] ?? []
          }
        }) as T,
        openReviewSession: o.noSession
          ? undefined
          : async ({ authorityId }: { authorityId: string }) => {
            opened.push(authorityId)
            return { association: {}, opener: {}, close: async () => { closed.push(authorityId) } } as never
          },
        vrgAuthorities: () => officerAuthoritiesWithScope(network, 'me', 'vrg')
      }
    }
  }

  it('lists pending device changes for vrg authorities only, and closes every session it opened', async () => {
    const d = deps()
    const tasks = await loadDeviceRequestTasks(d.deps)
    expect(tasks.map((t) => [t.type, t.requestId, t.authorityId, t.authorityName])).to.deep.equal([['device-request', 'r1', 'a-vrg', 'State']])
    expect(tasks[0]!.registrantLabel).to.equal('Lovelace, Ada')
    expect(d.opened).to.deep.equal(['a-vrg'])
    expect(d.closed).to.deep.equal(['a-vrg'])
  })

  it('lists nothing without a peer network, and a queue read failure contributes nothing', async () => {
    expect(await loadDeviceRequestTasks(deps({ noSession: true }).deps)).to.deep.equal([])
    const d = deps({ failQueue: 'a-vrg' })
    expect(await loadDeviceRequestTasks(d.deps)).to.deep.equal([])
    expect(d.closed).to.deep.equal(['a-vrg'])
  })
})

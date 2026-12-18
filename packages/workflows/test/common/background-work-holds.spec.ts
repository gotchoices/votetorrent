// Every long workflow that a user can switch away from holds background work for its whole run and lets
// go however it ends (here: each one's quickest exit, an early failure or refusal). The hold points are
// listed in docs/background-sync-scope.md.
import { expect } from 'chai'
import { setBackgroundWorkPort, type BackgroundWorkReason } from '../../src/common/background-work.js'
import { driveKeyholderDkg } from '../../src/authority/keyholder-dkg-driver.js'
import { releaseKeyholderShare } from '../../src/authority/key-release-ceremony.js'
import { createPeerSyncBinding } from '../../src/authority/attach-peer-sync-binding.js'
import { createRestRegistrationSyncBinding } from '../../src/authority/registration-bridge.js'
import { runRegistrationCeremony } from '../../src/voter/registration-ceremony.js'
import { runVoteSend } from '../../src/voter/run-vote-send.js'

function recordingPort () {
  const log: string[] = []
  const held: BackgroundWorkReason[] = []
  setBackgroundWorkPort({
    hold (reason) {
      log.push(`hold ${reason}`)
      held.push(reason)
      return () => {
        held.splice(held.lastIndexOf(reason), 1)
        log.push(`release ${reason}`)
      }
    },
  })
  return { log, held }
}

const vault = {
  getSecret: async () => undefined,
  putSecret: async () => undefined,
  hasSecret: async () => false,
  deleteSecret: async () => undefined,
}
const storage = {
  getItem: async () => null,
  setItem: async () => undefined,
  removeItem: async () => undefined,
}

describe('background-work hold points', () => {
  afterEach(() => setBackgroundWorkPort(undefined))

  it('key generation: driveKeyholderDkg holds for the drive', async () => {
    const rec = recordingPort()
    let heldDuring: BackgroundWorkReason[] = []
    const outcome = await driveKeyholderDkg(
      {
        vault: vault as never,
        storage,
        getEngine: async () => {
          heldDuring = [...rec.held]
          throw new Error('engine unavailable')
        },
      },
      'election-1',
      undefined
    )
    expect(outcome.error).to.not.equal(undefined)
    expect(heldDuring).to.deep.equal(['key-generation'])
    expect(rec.log).to.deep.equal(['hold key-generation', 'release key-generation'])
  })

  it('key generation: a call without vault or storage is still refused before any hold', async () => {
    const rec = recordingPort()
    let caught: unknown
    try {
      await driveKeyholderDkg({ getEngine: async () => undefined } as never, 'election-1', undefined)
    } catch (err) {
      caught = err
    }
    expect(caught).to.be.instanceOf(TypeError)
    expect(rec.log).to.deep.equal([])
  })

  it('key release: releaseKeyholderShare holds for the release', async () => {
    const rec = recordingPort()
    const outcome = await releaseKeyholderShare(
      { vault: vault as never, storage, getEngine: async () => { throw new Error('unused') } },
      { userId: 'kh-1' } as never
    )
    expect(outcome).to.deep.equal({ kind: 'failed', code: 'identity-not-found', authDenied: false })
    expect(rec.log).to.deep.equal(['hold key-release', 'release key-release'])
  })

  it('officer peer sync: syncNow holds for the pass, also when it fails', async () => {
    const rec = recordingPort()
    const binding = createPeerSyncBinding({
      getEngine: async () => undefined as never,
      createTransports: () => { throw new Error('unused') },
      resolveVault: () => vault as never,
      createSigner: async () => async () => { throw new Error('unused') },
    })
    let caught: unknown
    try {
      await binding.syncNow(undefined)
    } catch (err) {
      caught = err
    }
    expect((caught as Error).message).to.equal('peer sync requires an authority')
    expect(rec.log).to.deep.equal(['hold peer-sync', 'release peer-sync'])
  })

  it('registration intake: the REST syncNow holds for the pass', async () => {
    const rec = recordingPort()
    const binding = createRestRegistrationSyncBinding({
      getEngine: async () => undefined as never,
      loadTransport: () => { throw new Error('unused') },
    })
    let caught: unknown
    try {
      await binding.syncNow(undefined)
    } catch (err) {
      caught = err
    }
    expect((caught as Error).message).to.equal('rest sync requires an authority')
    expect(rec.log).to.deep.equal(['hold registration-intake', 'release registration-intake'])
  })

  it('voter registration: runRegistrationCeremony holds for the ceremony and its decision wait', async () => {
    const rec = recordingPort()
    let caught: unknown
    try {
      await runRegistrationCeremony({ shouldStop: () => true } as never)
    } catch (err) {
      caught = err
    }
    expect(caught).to.be.instanceOf(Error)
    expect(rec.log).to.deep.equal(['hold registration', 'release registration'])
  })

  it('vote send: runVoteSend holds for the send', async () => {
    const rec = recordingPort()
    const fn = async () => undefined
    const result = await runVoteSend(
      {
        node: null,
        readRendezvousAddrs: fn,
        toDialTarget: fn,
        openRecord: fn,
        getPort: fn,
        signingProducer: fn,
        send: fn,
        cancelSign: fn,
        canPrompt: () => true,
        nowMs: () => 0,
        sentStore: { read: fn, record: fn },
      } as never,
      { vtDebug: () => undefined, idPrefix: (id: string) => id } as never
    )
    expect(result).to.deep.equal({ kind: 'no-network' })
    expect(rec.log).to.deep.equal(['hold vote-send', 'release vote-send'])
  })
})

import { expect } from 'chai'
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RELAY_ENV_MAX, RelayEnvError, readRelayEnv, writeRelayEnv } from '../src/relay/relay-env.js'

/** A well-formed loopback address with a placeholder peer id: a fixture value, not a real relay. */
const ADDR = '/ip4/127.0.0.1/tcp/4001/ws/p2p/12D3KooWFixtureFixtureFixtureFixtureFixtureFixture1'
/** A pool fixture: distinct placeholder peer ids on distinct loopback ports. */
const poolAddr = (i: number): string => `/ip4/127.0.0.1/tcp/${4100 + i}/ws/p2p/12D3KooWFixtureFixtureFixtureFixtureFixturePool${String(i).padStart(2, '0')}`

function refusal (fn: () => unknown): RelayEnvError {
  try {
    fn()
  } catch (err) {
    expect(err).to.be.instanceOf(RelayEnvError)
    expect((err as Error).name).to.equal('RelayEnvError')
    return err as RelayEnvError
  }
  expect.fail('readRelayEnv did not throw')
}

describe('relay-env', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'vt-relay-env-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('round-trips a multiaddr through writeRelayEnv and readRelayEnv with mode 0600', () => {
    const p = join(dir, 'relay.env')
    writeRelayEnv(p, ADDR)
    expect(statSync(p).mode & 0o777).to.equal(0o600)
    const text = readFileSync(p, 'utf8')
    expect(text.split('\n')).to.deep.equal([`RELAY_MULTIADDR=${ADDR}`, ''])
    expect(readRelayEnv(p)).to.deep.equal({ multiaddr: ADDR, multiaddrs: [ADDR] })
  })

  it('round-trips a relay pool in file order, the first line the primary', () => {
    const p = join(dir, 'relay.env')
    const pool = [poolAddr(1), poolAddr(2), poolAddr(3)]
    writeRelayEnv(p, pool)
    expect(statSync(p).mode & 0o777).to.equal(0o600)
    expect(readFileSync(p, 'utf8')).to.equal(pool.map((a) => `RELAY_MULTIADDR=${a}\n`).join(''))
    expect(readRelayEnv(p)).to.deep.equal({ multiaddr: pool[0], multiaddrs: pool })
  })

  it('reads every RELAY_MULTIADDR line among the rig lines and skips a line that is not one token, as before', () => {
    const p = join(dir, 'relay.env')
    writeFileSync(p, `PEER_ID=x\nRELAY_MULTIADDR=${poolAddr(1)}\nLAN_IP=192.0.2.1\nRELAY_MULTIADDR=${poolAddr(2)} trailing\nRELAY_MULTIADDR=${poolAddr(3)}\n`, { mode: 0o600 })
    expect(readRelayEnv(p).multiaddrs).to.deep.equal([poolAddr(1), poolAddr(3)])
  })

  it('refuses a pool with a malformed later line with code shape and does not echo it', () => {
    const p = join(dir, 'relay.env')
    writeFileSync(p, `RELAY_MULTIADDR=${poolAddr(1)}\nRELAY_MULTIADDR=/ip4/127.0.0.1/tcp/2/ws/SENTINELADDR\n`, { mode: 0o600 })
    const err = refusal(() => readRelayEnv(p))
    expect(err.code).to.equal('shape')
    expect(err.message).to.not.include('SENTINELADDR')
  })

  it('refuses two lines naming the same relay peer id with code duplicate, on read and on write', () => {
    const p = join(dir, 'relay.env')
    const sameId = poolAddr(1).replace('/tcp/4101/', '/tcp/4199/')
    writeFileSync(p, `RELAY_MULTIADDR=${poolAddr(1)}\nRELAY_MULTIADDR=${sameId}\n`, { mode: 0o600 })
    expect(refusal(() => readRelayEnv(p)).code).to.equal('duplicate')
    expect(refusal(() => writeRelayEnv(join(dir, 'other.env'), [poolAddr(1), sameId])).code).to.equal('duplicate')
  })

  it(`refuses more than ${RELAY_ENV_MAX} relays with code too-many, and an empty list on write with code no-multiaddr`, () => {
    expect(RELAY_ENV_MAX).to.equal(8)
    const p = join(dir, 'relay.env')
    const many = Array.from({ length: RELAY_ENV_MAX + 1 }, (_, i) => poolAddr(i + 1))
    writeFileSync(p, many.map((a) => `RELAY_MULTIADDR=${a}\n`).join(''), { mode: 0o600 })
    expect(refusal(() => readRelayEnv(p)).code).to.equal('too-many')
    writeRelayEnv(p, many.slice(0, RELAY_ENV_MAX))
    expect(readRelayEnv(p).multiaddrs).to.have.lengthOf(RELAY_ENV_MAX)
    expect(refusal(() => writeRelayEnv(join(dir, 'other.env'), [])).code).to.equal('no-multiaddr')
  })

  it('refuses a missing file with code missing', () => {
    const err = refusal(() => readRelayEnv(join(dir, 'absent.env')))
    expect(err.code).to.equal('missing')
  })

  it('refuses a group-writable relay.env with code mode', () => {
    const p = join(dir, 'relay.env')
    writeRelayEnv(p, ADDR)
    chmodSync(p, 0o620)
    const err = refusal(() => readRelayEnv(p))
    expect(err.code).to.equal('mode')
  })

  it('refuses a file without a RELAY_MULTIADDR line with code no-multiaddr', () => {
    const p = join(dir, 'relay.env')
    writeFileSync(p, 'STARTED_AT=today\nPEER_ID=\n', { mode: 0o600 })
    const err = refusal(() => readRelayEnv(p))
    expect(err.code).to.equal('no-multiaddr')
  })

  it('refuses a malformed address with code shape and does not echo it', () => {
    const bad = '/ip4/127.0.0.1/tcp/1/ws/SENTINELADDR'
    const p = join(dir, 'relay.env')
    writeFileSync(p, `RELAY_MULTIADDR=${bad}\n`, { mode: 0o600 })
    const read = refusal(() => readRelayEnv(p))
    expect(read.code).to.equal('shape')
    expect(read.message).to.not.include('SENTINELADDR')
    const write = refusal(() => writeRelayEnv(join(dir, 'other.env'), bad))
    expect(write.code).to.equal('shape')
    expect(write.message).to.not.include('SENTINELADDR')
  })
})

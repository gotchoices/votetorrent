// P12 storage leaves (rn-leveldb) and P13 lock waits (db-core Latches, the Quereus exec mutex),
// installed through the device profiler as the Metro transformer hands the modules over.
import { expect } from 'chai'
import { createHash } from 'node:crypto'

import { installDeviceProfiler, type DeviceProfiler, type Hist } from '../../src/profiler/index.js'

function fakeLevelDb () {
  const data = new Map<string, string>()
  class LevelDBWriteBatch {
    ops: Array<[string, string | undefined]> = []
    put (k: string, v: string): void { this.ops.push([k, v]) }
    delete (k: string): void { this.ops.push([k, undefined]) }
    close (): void {}
  }
  class LevelDBIterator {
    private keys: string[] = []
    private i = 0
    constructor (keys: string[]) { this.keys = keys.sort() }
    seekToFirst (): this { this.i = 0; return this }
    seek (t: string): this { this.i = this.keys.findIndex((k) => k >= t); if (this.i < 0) this.i = this.keys.length; return this }
    seekLast (): this { this.i = this.keys.length - 1; return this }
    valid (): boolean { return this.i >= 0 && this.i < this.keys.length }
    next (): void { this.i++ }
    prev (): void { this.i-- }
    keyStr (): string { return this.keys[this.i] as string }
    keyBuf (): ArrayBuffer { return new TextEncoder().encode(this.keyStr()).buffer }
    valueStr (): string { return data.get(this.keyStr()) as string }
    valueBuf (): ArrayBuffer { return new TextEncoder().encode(this.valueStr()).buffer }
    compareKey (t: string): number { return this.keyStr() < t ? -1 : this.keyStr() > t ? 1 : 0 }
    close (): void {}
  }
  class LevelDB {
    put (k: string, v: string): void { data.set(k, v) }
    delete (k: string): void { data.delete(k) }
    getStr (k: string): string | null { return data.get(k) ?? null }
    getBuf (k: string): ArrayBuffer | null { const v = data.get(k); return v === undefined ? null : new TextEncoder().encode(v).buffer }
    newIterator (): LevelDBIterator { return new LevelDBIterator([...data.keys()]) }
    write (b: LevelDBWriteBatch): void { for (const [k, v] of b.ops) v === undefined ? data.delete(k) : data.set(k, v) }
    close (): void {}
    merge (): void {}
  }
  return { LevelDB, LevelDBWriteBatch, LevelDBIterator }
}

describe('profiler: storage leaves and lock waits', function () {
  this.timeout(10_000)
  let prof: DeviceProfiler | undefined
  const g = globalThis as unknown as Record<string, unknown>
  afterEach(() => {
    prof?.stop()
    delete g.__VT_PROFILER__
    ;(g[Symbol.for('vt.profiler.promiseContext') as unknown as string] as { uninstall?: () => void } | undefined)?.uninstall?.()
    prof = undefined
  })

  const install = (modules: Record<string, Record<string, unknown>>, lines: unknown[][]): DeviceProfiler => installDeviceProfiler({
    label: 'redmi-8',
    role: 'voter',
    sink: { write: (l) => lines.push(JSON.parse(l) as unknown[]), flush: () => {} },
    nowUs: () => Math.round(performance.now() * 1000),
    epochMs: () => Date.now(),
    sha256Hex: (t) => createHash('sha256').update(t, 'utf8').digest('hex'),
    modules,
    calibrate: false,
    codecs: false
  })

  const histsByName = (lines: unknown[][]): Record<string, Hist> => {
    const names = new Map<number, string>()
    for (const l of lines) if (l[0] === 'n') names.set(Number(l[1]), String(l[2]))
    const h = lines.filter((l) => l[0] === 'h').pop() as [string, number, Record<string, Hist>] | undefined
    const out: Record<string, Hist> = {}
    for (const [k, v] of Object.entries(h?.[2] ?? {})) {
      const [root, cat, id, a] = k.split('|')
      out[`${names.get(Number(root))}|${cat}|${names.get(Number(id))}${a === undefined ? '' : '|' + a}`] = v
    }
    return out
  }

  it('times every rn-leveldb call as a kv leaf with byte lengths, results unchanged, no key or value text', () => {
    const lines: unknown[][] = []
    const ns = fakeLevelDb()
    prof = install({ '@optimystic/rn-leveldb': ns }, lines)
    const db = new ns.LevelDB()
    prof.step('store', () => {
      db.put('k1', 'value-one')
      const b = new ns.LevelDBWriteBatch()
      b.put('k2', 'value-two')
      b.delete('k1')
      db.write(b)
      expect(db.getStr('k2')).to.equal('value-two')
      expect(db.getStr('k1')).to.equal(null)
      const it = db.newIterator().seekToFirst()
      let n = 0
      while (it.valid()) { it.valueStr(); it.next(); n++ }
      it.close()
      expect(n).to.equal(1)
    })
    prof.flush()
    const h = histsByName(lines)
    expect(h['voter.store|kv.put|LevelDB.put']?.bi).to.equal(11)
    expect(h['voter.store|kv.batch|LevelDBWriteBatch.put']?.n).to.equal(1)
    expect(h['voter.store|kv.write|LevelDB.write']?.n).to.equal(1)
    expect(h['voter.store|kv.get|LevelDB.getStr']?.n).to.equal(2)
    expect(h['voter.store|kv.get|LevelDB.getStr']?.bo).to.equal(9)
    expect(h['voter.store|kv.iter|LevelDBIterator.valid']?.n).to.equal(2)
    expect(h['voter.store|kv.iter|LevelDBIterator.valueStr']?.bo).to.equal(9)
    const text = lines.map((l) => JSON.stringify(l)).join('\n')
    expect(text).to.not.include('value-')
    expect(text).to.not.include('"k1"')
  })

  it('times the wait for a Latches lock and the Quereus exec mutex as sync.lock, apart from the work', async () => {
    const lines: unknown[][] = []
    class Latches {
      static lockQueues = new Map<string, Promise<void>>()
      static async acquire (key: string): Promise<() => void> {
        const tail = this.lockQueues.get(key) ?? Promise.resolve()
        let done!: () => void
        this.lockQueues.set(key, new Promise<void>((r) => { done = r }))
        await tail
        return done
      }
    }
    class Database {
      private m: Promise<void> = Promise.resolve()
      async _acquireExecMutex (): Promise<() => void> {
        const prev = this.m
        let done!: () => void
        this.m = new Promise<void>((r) => { done = r })
        await prev
        return done
      }
    }
    prof = install({ 'db-core': { Latches }, quereus: { Database } }, lines)
    const db = new Database()
    const hold = async (acquire: () => Promise<() => void>, ms: number): Promise<void> => {
      const release = await acquire()
      await new Promise((r) => setTimeout(r, ms))
      release()
    }
    // one step each, both acquirers called before any await (Node's native await drops the
    // Promise-chain context; the phones' Babel-compiled awaits keep it)
    await prof.step('latch', () => Promise.all([hold(() => Latches.acquire('b1'), 60), hold(() => Latches.acquire('b1'), 0)]))
    await prof.step('mutex', () => Promise.all([hold(() => db._acquireExecMutex(), 60), hold(() => db._acquireExecMutex(), 0)]))
    prof.flush()
    const spans = lines.filter((l) => l[0] === 's') as unknown[][]
    const names = new Map<number, string>()
    for (const l of lines) if (l[0] === 'n') names.set(Number(l[1]), String(l[2]))
    const waits = (name: string): number[] => spans.filter((s) => names.get(Number(s[4])) === name).map((s) => Number(s[6]))
    // the second acquirer of each lock waited about as long as the first held it
    const latch = waits('Latches.acquire')
    const mutex = waits('sql.mutex')
    expect(Math.max(...latch, 0)).to.be.at.least(45_000)
    expect(Math.max(...mutex, 0)).to.be.at.least(45_000)
    expect(lines.some((l) => l[0] === 'n' && l[3] === 'sync.lock')).to.equal(true)
    // no lock wait left as a background root
    expect(lines.filter((l) => l[0] === 'r' && l[2] === 'bg')).to.have.length(0)
    expect(JSON.stringify(lines)).to.not.include('b1')
  })
})

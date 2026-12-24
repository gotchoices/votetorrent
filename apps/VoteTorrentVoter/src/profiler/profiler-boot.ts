// The on-device profiler's boot module. index.js imports it right after polyfills.bootstrap.js and
// BEFORE native-crypto.js, so the native crypto backends and every library module that loads later
// are handed to the profiler (see metro.profile.js). In a normal bundle PROFILE_ENABLED is false and
// this module does nothing: its requires sit inside the branch.
//
// Profiled, it writes one trace per app start, in parts of at most PART_LIMIT_CHARS each:
//   Android  /sdcard/Android/data/<app id>/files/vt-profile/<role>-<label>-<start ms>.p<NNN>.trace.jsonl
//   iOS      <Documents>/vt-profile/<role>-<label>-<start ms>.p<NNN>.trace.jsonl
// pulled by `vt profile device pull`, which joins the parts (p001, p002, … in order) back into one
// <role>-<label>-<start ms>.trace.jsonl. Parts exist because devicectl could not copy a growing
// ~90 MB iOS trace (run 2026-12-14: it stopped at a 10 MB boundary each time); a closed part is
// never written again. Every part holds whole lines only. The trace holds names, timings, counts
// and 8-hex join keys only (see @votetorrent/workflows/profiler). BYTE-IDENTICAL in both apps.
import { Platform } from 'react-native';
import appJson from '../../app.json';
import { PROFILE_ENABLED } from './profile-config';

const FLUSH_LIMIT_BYTES = 8 * 1024 * 1024;
const PART_LIMIT_CHARS = 32 * 1024 * 1024;

function slug(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 24) || 'device'
  );
}

function deviceFacts(): { label: string; facts: Record<string, string | number | boolean> } {
  const c = (Platform.constants ?? {}) as Record<string, unknown>;
  const model = typeof c.Model === 'string' ? c.Model : Platform.OS === 'ios' ? 'iPhone' : 'android';
  const os = Platform.OS === 'ios' ? `iOS ${String(c.osVersion ?? Platform.Version)}` : `Android ${String(c.Release ?? Platform.Version)}`;
  return {
    label: slug(model),
    facts: {
      model,
      brand: typeof c.Brand === 'string' ? c.Brand : Platform.OS === 'ios' ? 'Apple' : '',
      os,
      build: __DEV__ ? 'debug' : 'release',
      engine: typeof (globalThis as { HermesInternal?: unknown }).HermesInternal === 'object' ? 'hermes' : 'jsc',
      emulator: model.startsWith('sdk_') || /emulator|simulator/i.test(model),
    },
  };
}

/** RN's startup marks (ms on the performance.now() clock) as µs; a mark not yet set is left out. */
function startupMarks(): Record<string, number> {
  const out: Record<string, number> = {};
  try {
    const t = (performance as unknown as { rnStartupTiming?: Record<string, unknown> }).rnStartupTiming;
    for (const k of ['startTime', 'initializeRuntimeStart', 'executeJavaScriptBundleEntryPointStart', 'endTime']) {
      const v = t?.[k];
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) out[k] = Math.round(v * 1000);
    }
  } catch {
    // not available: the report says so
  }
  return out;
}

function boot(): void {
  const installStartUs = Math.round(performance.now() * 1000);
  const { installDeviceProfiler, DEVICE_STEPS } = require('@votetorrent/workflows/profiler');
  const qc = require('react-native-quick-crypto');
  const fs = require('@dr.pogodin/react-native-fs');
  const role = /authority/i.test(String((appJson as { name?: string }).name)) ? 'authority' : 'voter';
  const { label, facts } = deviceFacts();
  const dir = `${Platform.OS === 'android' ? fs.ExternalDirectoryPath : fs.DocumentDirectoryPath}/vt-profile`;
  const base = `${dir}/${role}-${label}-${Date.now()}`;
  const partFile = (n: number): string => `${base}.p${String(n).padStart(3, '0')}.trace.jsonl`;
  const file = partFile(1);
  // the part being written and how much it holds; a batch that would take it past the limit opens
  // the next part (a part is only past the limit when one batch alone is)
  let part = 1;
  let partChars = 0;

  let buf: string[] = [];
  let bytes = 0;
  let dropped = 0;
  // the writer's own cost (react-native-fs base64-encodes each batch in JS before the native write):
  // profiler overhead, reported in the `sink` meta and never inside a step
  let writes = 0;
  let writtenChars = 0;
  let writeUs = 0;
  let writing: Promise<void> | null = null;
  const ready: Promise<unknown> = fs.mkdir(dir).catch(() => undefined);
  const flush = (): void => {
    if (writing !== null || buf.length === 0) return;
    const text = buf.join('');
    buf = [];
    bytes = 0;
    if (partChars > 0 && partChars + text.length > PART_LIMIT_CHARS) {
      part++;
      partChars = 0;
    }
    partChars += text.length;
    const target = partFile(part);
    writing = ready
      .then(() => {
        const t0 = performance.now();
        const done = fs.appendFile(target, text, 'utf8');
        writeUs += Math.round((performance.now() - t0) * 1000);
        writes++;
        writtenChars += text.length;
        return done;
      })
      .catch(() => {
        dropped += text.length;
      })
      .then(() => {
        writing = null;
      });
  };
  const sink = {
    write(line: string) {
      if (bytes > FLUSH_LIMIT_BYTES) {
        dropped += line.length;
        return;
      }
      buf.push(line);
      bytes += line.length;
    },
    flush,
  };
  const hermes = (globalThis as { HermesInternal?: { getInstrumentedStats?: () => Record<string, unknown> } }).HermesInternal;
  const prof = installDeviceProfiler({
    label,
    role,
    sink,
    nowUs: () => Math.round(performance.now() * 1000),
    epochMs: () => Date.now(),
    sha256Hex: (text: string) => qc.createHash('sha256').update(text, 'utf8').digest('hex'),
    steps: DEVICE_STEPS,
    device: facts,
    runtimeStats: typeof hermes?.getInstrumentedStats === 'function' ? () => hermes.getInstrumentedStats?.() : undefined,
  });
  const appVersion = String((require('../../package.json') as { version?: string }).version ?? '');
  const readyUs = Math.round(performance.now() * 1000);
  prof.tracer.meta({
    app: { role, version: appVersion },
    startup: { ...startupMarks(), profilerInstallStartUs: installStartUs, profilerReadyUs: readyUs },
  });
  let startupDone = 'endTime' in startupMarks();
  (globalThis as Record<string, unknown>).__VT_PROFILE_FILE__ = file;
  console.log(`[vt-profile] on role=${role} label=${label} build=${facts.build} file=${file.split('/').slice(-2).join('/')}`);
  // a summary line every 30 s, so a live run shows the profiler is alive and what it has counted
  setInterval(() => {
    const s = prof.summary();
    if (!startupDone) {
      // the end mark is set after the first frame; written again once it is
      const marks = startupMarks();
      if ('endTime' in marks) {
        startupDone = true;
        prof.tracer.meta({ startup: { ...marks, profilerInstallStartUs: installStartUs, profilerReadyUs: readyUs } });
      }
    }
    prof.tracer.meta({ sink: { writes, chars: writtenChars, writeUs, droppedChars: dropped, parts: part } });
    console.log(`[vt-profile] spans=${s.spans} roots=${s.roots} steps=${s.stepRules} missing=${s.stepsMissing} modules=${s.modules} patched=${s.patchedMethods} dropped=${dropped + s.dropped}`);
  }, 30000);
}

if (PROFILE_ENABLED) {
  try {
    boot();
  } catch (error) {
    console.warn(`[vt-profile] boot failed: ${(error as Error)?.message ?? String(error)}`);
  }
}

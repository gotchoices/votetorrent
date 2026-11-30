# VoteTorrent → Optimystic / Sereus / Quereus: all open issues, explained, in priority order

For n8allan and his agent. Written 24 Nov 2026 by the VoteTorrent team (GitHub `risavian`, `aarashrestha`).

Stack we run: `@optimystic/*` 1.29.0, `@serfab/cadre-core` 1.24.0, `@quereus/quereus` 5.6.1, `p2p-fret` 1.3.0, libp2p 3.x. Every file:line below is in those versions' `src/` as shipped in the npm packages.

Priority = measured impact on a real election run by phones through a public relay. Items 1–3 are new and unfiled; they came out of a profiled all-host election this morning. Items 4+ are open issues, ours and others', that still hit us.

---

## How we measured (so your agent can reproduce without phones)

A full election on one Mac: an officer, two keyholders (kh-a, kh-b), three voters, six Node processes, talking **only** through a public wss relay. Driver: `tools/lean-rig` in the VoteTorrent repo. Instrumentation: `--cpu-prof` on every process, plus `DEBUG=optimystic:db-p2p:protocol-client,optimystic:db-p2p:cluster,optimystic:db-core:network-transactor,sereus:cadre:*`. Every leg passed. Per-step results:

| Step | Wall | CPU busy | What the time is |
|---|---|---|---|
| Election create + invites + ballot | 19.5 s | 32 % | **395 remote block reads, 14.8 s** (p50 25 ms), 66 cluster transactions 4.7 s |
| DKG (2 keyholders) | 8.3 s | 40 % | the only CPU-bound step; `@noble/curves` 1.2 s |
| **One officer approval (`completeSignature`)** | **7.2–7.5 s** | 32 % | **~189 remote block reads, 5.9 s, strictly sequential**; only 16 cluster txs (1.2 s) |
| Voter join (admit + first sync) | 22.8 s | — | admit 3.4 s; sync 19.4 s = 444 remote reads + control block-transfer 11.2 s |
| Vote pool | 30 s | idle | our own timers (20 s quiet window), not your code |
| Key release / tally / publish | 2.3 / 1.0 / 0.8 s | — | fine |

A relay round trip on this LAN is ~25 ms. On a phone it is 100–500 ms, so the same 189 reads are 20–90 s per approval. That is the slowness our officers see.

---

## 1. A node that holds a block still reads it over the network: the self-read tier is gated off (NEW, unfiled)

**Symptom.** The officer holds every block of the strand (default `strandClusterSize` 4, three serving peers, `device` preset has `strandCohortMember: true`), yet 183 of its 189 reads in one approval went to the two keyholders through the relay. The target peers are the other two members, never itself.

**Where.** `@optimystic/db-p2p/src/libp2p-key-network.ts`
- `findCoordinator` (L999) with `intent: 'read'` first calls `selfReadVerdict` (L976), which picks self only if `shouldAllowSelfCoordination('read')` (L699) allows.
- That guard refuses with `suspicious-shrinkage` when `1 - estimate/networkHighWaterMark > 0.5`.
- `networkHighWaterMark` only ever grows (`updateNetworkObservations`, L501, on every `connection:open`), is **persisted** across restarts, and decays only after three consecutive isolated sessions.

**Evidence.** The officer's and kh-a's persisted state (`strandNetworkState … networkHighWaterMark`) says **14**; kh-b says 4. This network never had more than ~7 ring entries (3 members, 3 voters, 1 relay). With the estimate near 7, the officer's guard refuses forever (`1 - 7/14 = 0.5`). It fits the data: during the restart window, before connections were up, 75 % of reads were local (guard not reached); DKG reads were half local (kh-b, mark 4) and half remote (kh-a, mark 14).

**Not yet proven.** `optimystic:db-p2p:libp2p-key-network` was not in this run's DEBUG. Our next run arms it; the line to look for is `self-coord-blocked: suspicious-shrinkage current=… hwm=14 … intent=read`, and the counter-evidence would be `findCoordinator:done … source=self-read`.

**Why it matters more than it looks.** A read-intent refusal is "deferrable" by design (a read can always be answered locally), but in practice it is only honoured when `connected.length === 0`. A connected, healthy, responsible node therefore pays a relay round trip for every refresh, for the life of the persisted mark.

**Suggestion.** For `intent: 'read'`, treat `suspicious-shrinkage` and `partition-detected` as a *preference*, not a refusal, when self is in the cohort and the block is present locally with a revision ≥ the caller's floor. Or: bound the high-water mark's lifetime (decay towards the current estimate over hours), not only after three isolated sessions. Either removes ~95 % of our read round trips.

---

## 2. Every statement refreshes every tree it touches, one at a time (NEW, unfiled; design-level)

**Symptom.** 189 reads per approval = 189 collection refreshes. `completeSignature` runs ~130 SQL statements (31 in the task engine, 25 in signing, 68 in `register()`, 7 in finalize). Each live read first does `tree.update()` on the table and on each index it uses; each refresh is one `readLogEnds` (`db-core/src/collection/collection.ts` L3352): header + known tail = the `get blockIds=2` lines. Measured concurrency: one read in flight for 5.2 s of the 7.2 s window, two for 0.34 s, never more.

**Where.** `quereus-plugin-optimystic/src/optimystic-module.ts` `refreshLive` (L2388), and the note at L5882: "every `query()` pulls from the log first (`collection.update()`), so on a remote table each seek pays at least one round trip." Indexes: `schema/index-manager.ts` L647.

**Related closed work.** #43/#48/#56 (idle consults) and #39/#45 (attach, cohort assembly) each removed a class of repeated reads; this one is the remaining structural multiplier: statements × trees × 1 RTT.

**Suggestions, in order of leverage.**
1. Fix item 1: a local answer makes each refresh ~1 ms and the problem mostly disappears.
2. A per-collection "known current" mark, cleared by the change notification the plugin already receives (`localChangeNotifier`/cohort-topic), so an unchanged tree is not re-read within a statement or a short window. Your own NOTE in `findCoordinator`'s doc block proposes exactly this.
3. Refresh all trees a statement will touch in parallel (one `Promise.all`), instead of lazily per seek.

---

## 3. FRET's size estimate overshoots and poisons the high-water mark for good (NEW, unfiled; p2p-fret)

**Symptom.** Two of three members persisted `networkHighWaterMark: 14` on a ≤7-entry ring.

**Where.** `p2p-fret/src/estimate/size-estimator.ts` (arc-length over successor/predecessor gaps around self) blended in `service/size-observer.ts` `blend()` with peers' own estimates (recency × confidence weighting). With few entries, one wide gap or one peer's inflated observation doubles the estimate. db-p2p then stores the maximum ever seen and never lowers it.

**Why it matters.** Item 1's guard divides by this number. Any transient overshoot becomes a permanent 2× denominator.

**Suggestion.** Either cap `size_estimate` at the number of confirmed entries × a small factor when `sources` is small, or have db-p2p keep a decaying mark instead of a lifetime maximum. We don't know yet which observation produced 14; we will log the blend inputs in the next run.

---

## 4. sereus#63 (OPEN): no hook to keep read-only members out of write cohorts

**Symptom.** One unresponsive dashboard browser or phone in the control cohort made every control write 84–105 s; key release 298 s vs 1.5 s without it (measured on optimystic 1.27). Also C0 in our rig: a joiner's invitation listed 4 members instead of 3 when a browser was watching.

**What we carry.** A 53-hunk cadre-core patch (`.yarn/patches/@serfab-cadre-core-npm-1.24.0-votetorrent.patch`) adding `controlCohortRefusal`, `strandCohortRefusal` and an `edgeReader` protocol so Voter phones are members but never coordinators or approvers. Proven host-side 2026-11-16 (a refused voter still gets its registration and vote written; control writes 22–28 ms with the voter present).

**Note on Optimystic#64 (CLOSED).** 1.29.0 ships `cluster/supermajority-coupling.ts`, so the "wait for every member in both rounds" half of this should be gone. We have not re-measured the 298 s case on 1.29; if you confirm the early return landed in 1.28/1.29, we will re-run and this item drops to "refusal hook for correctness only" (a browser should still never be an approver).

---

## 5. sereus#64 (OPEN): relay drops a reservation; cadre-core never re-books

**Symptom.** The relay (`tunnel.inspiringlab.com.np`, circuit-relay-v2) drops a phone's reservation while the WebSocket stays open. cadre-core's supervisor decides "held" from its **local** addresses (`relay-reservation.js` `circuitMultiaddrsVia`), so it never re-reserves. Joiners sit on "Joining" (browser log `NO_RESERVATION` per redemption pass); strand readers time out (`StrandReadError`, 120 s). Seen with reservations < 35 min old, so not the 2 h TTL.

**What we carry.** A patch hunk that re-sends RESERVE every 5 min. Suggestion: treat a `NO_RESERVATION` hop-denial from the relay as authoritative and re-reserve at once; and/or verify the reservation with the relay rather than from local addrs.

---

## 6. sereus#23 (OPEN, feature request): strand-addr for an unauthenticated read-only peer

Our public election page is an Edge reader with no party key. It has no sanctioned way to resolve a strand's addresses (`strand-addr` refuses non-members). We carry an "observer" patch. Related things we hit on the way: the page node must be named `strand-<id>` (every protocol id is namespaced by it); its watch never registers with the cohort (`isAttached` false), yet it wakes because members **push blocks to an anonymous Edge reader** anyway. Liveness works, but not through the threshold-signed notification path, and we don't know if that push is intended.

---

## 7. sereus#53 (OPEN, kjeib) with our evidence: an equal-revision control fork never heals

**Our case (2026-10-23).** A phone Authority was force-stopped mid-run; on reboot its self-publish committed revs 282–283 alone on a stale base. Officer and phone then sat at the **same** revision with different content. `db-p2p previewCommitDigest` rejects every write from the other side (`content-digest-mismatch`) and abstains only when revisions differ, so an equal-rev fork is permanent. Every address record then goes stale and peers cannot redial. Re-founding the election network does not help; the fork is in the party control DB all networks share.

Repro: a Node test in our planning notes (`fork-digest.test.mjs`, two nodes, equal rev, different content). Suggestion: on equal-rev/different-digest, fall back to lineage comparison (who has the longer signed chain) instead of mutual refusal.

---

## 8. sereus#65 (OPEN, kjeib): a joiner's first write can get ahead of its membership redemption

Likely relevant to our voter join (22.8 s, of which 19.4 s is first sync with 444 reads + control block-transfer up to 2 s per call). We have not isolated the 1.22 regression on our side; listing it because our joiners run exactly that path over a slow relay.

---

## 9. Optimystic#40 (OPEN, kjeib): peer-store churn in `findCluster`, ~15 % of a phone's JS thread

Consistent with what we see: `uint16BEDecode` (`@chainsafe/libp2p-noise`) is 0.25–0.47 s of CPU in *every* window of our profile, i.e. message framing for very many small RPCs. Fewer RPCs (items 1–2) is the real fix; this is the per-RPC overhead.

---

## 10. sereus#48 (OPEN, kjeib): fixed deadlines collapse on a phone-shaped link

Our phone runs show the same shape: joins and DKG that pass in seconds on the host take minutes on a Redmi 8 over the relay, and failures are timeouts, not errors. We have no repro beyond kjeib's.

---

## 11. Quereus planner items that touch our reads (OPEN, kjeib): #30, #35, #36

- #30 `WHERE col IN (SELECT …)` as a full-scan semi hash-join. We rewrote one such read; others may remain.
- #35/#36 IndexedDB store: no index-only read, two requests per key on multi-seek. Our web dashboard and public page run on IndexedDB.
- From our own spike (110): `(:x is null or Cursor > :x)` never becomes an index range (806 ms vs 29 ms at 5,000 rows) — we rewrite it; and adding a second equality predicate made the planner pick the wrong index. Not filed; happy to file with the probe if you want them.

---

## Closed upstream, still open on our side (please confirm the version)

| Issue | What we still do | What would let us drop it |
|---|---|---|
| Optimystic#68 `certifyClaim` re-verifies | our db-p2p 1.29.0 patch still carries a memo hunk | tell us the version with the memo; we drop the hunk |
| Optimystic#67 matchmaking needs 14 of 16 | pools go through our own rendezvous; spec RM-3 pins the refusal (flip-on-fix) | confirm `minSigs` is configurable/lowered in 1.29; we re-run RM-3 |
| Optimystic#64 wait-for-all | nothing, but last device numbers are from 1.27 | confirm super-majority early return is in 1.29 |
| Optimystic#65 redirect names the asker | nothing (1.29 has `repo/redirect.ts`) | — |
| Optimystic#59 native p256/secp verify | wired via quick-crypto (`setCryptoBackend`) | — |
| sereus#19–22, #28, #34, #46, #52 | tests in our planning notes (`npm pack` + `node --test`) | they pass on 1.24; thank you |
| quereus#28 (datetime Z-strip before immediate CHECK) | 10-hunk quereus 5.6.1 patch remains, in `runtime/emit/{dml-executor,insert,update,write-coercion}.js` and `runtime/row-constraints.js` (`.yarn/patches/@quereus-quereus-npm-5.6.1-votetorrent.patch`) | we will re-check each hunk against 5.6.1 and report; the #34 yield hunk is already retired |

## Not your repos, but shaping the symptoms above

- `main-event` 1.0.4: `removeEventListener` removed the original, not the wrapper, so multistream-select's read buffer stayed subscribed for the connection's life and aborted at 4 MiB (`StreamBufferError`), closing WebSockets with 1006 and leaving the far side a ghost "open" connection. Root of several of our "cohort-unreachable on a founder" reports (cf. Optimystic#32). Fixed in 1.0.5.
- `@libp2p/websockets` 10.1.x: an aborted dial is never closed; we patch 10.1.25.

## What VoteTorrent does meanwhile

Voter phones are refused from write cohorts (our patch); keyholder phones are not (they must sign). We are building a headless `vt` CLI over the same engines so every protocol path can be profiled and regression-tested on Node, without phones. The profile above is the first output of that path; the same run with the key-network namespace armed, and then with one phone as a keyholder, follows this week. Raw profiles, logs and the analysis scripts are kept outside the repo; ask and we will share the run folder.

# Automatic device approvals by a serving phone (design, for decision)

Status: **proposal.** A working implementation of the recommended options is on the branch
`feat/peer-device-approvals` (schema version 5), kept off `feat/VoterConnectNetwork` and the tester
APKs until the founder approves. Choosing differently means reworking or dropping that branch.

## What the docs ask for

- `administration.md`, Security Model: "Some operations, such as approving device Associations for
  Registrants, may be automated. Automated operations can be signed by one of the Authority's peers
  (using the private key associated with the PeerID's public key)."
- `registration.md`: "The authority will have a presence as one or more peers on the Election
  Network, and the list of its peers will be published and amended in AuthorityPeers."

1.1.2 already lets an officer list a phone as one of the authority's peers (Settings → Serve
<authority> from this phone). This design is the next step: a listed phone that stays open approves
**device changes** on its own, with no fingerprint, when the authority's rules already say the change
is automatic.

## What happens today

A voter who changes phones sends a device-change request with the registration code they were given.
When the authority's intake policy says re-association is **automatic** and the code matches exactly
one registration, the change needs no human judgement. But it still needs an officer's phone,
because every write on that route is signed by an officer:

| Write | Table | Check today |
|---|---|---|
| Issue the attestation challenge | `AttestationChallenge` insert | a 'vrg' session that reached its threshold (`AdminSignature`) |
| Mark the request "challenge issued" | `AssociationRequest` 'p' → 'c' | the same |
| Record the new device | `Association` insert (plus its own `SignorKey` signature) | the same |
| Record the attestation detail | `AssociationPrivate` insert | the same |
| Mark the request approved | `AssociationRequest` 'c' → 'a' | the same |

A session can only be started by an officer (`AdminSigning.UserIdValid` requires an `Officer` row),
and an officer's device key asks for a fingerprint on every signature. So today an automatic change
waits until an officer opens the app, and then costs that officer prompts.

## Proposal

A serving phone gets its **own signing key**. An officer registers it (one fingerprint), and it can
sign **only** the five writes above, **only** on the automatic route, **only** while the phone is
listed as one of the authority's peers.

### Pieces

1. **Peer signing key.** When an officer turns on "Serve <authority> from this phone", the phone also
   creates a signing key that needs no fingerprint (Android Keystore / iOS Secure Enclave, no user
   authentication). The officer's one signed write lists the phone **and** records its public key in
   a new table, `AuthorityPeerKey (AuthorityId, PeerId, SigningKey)`. That write needs the 'cap' scope
   (Configure Authority Peers), like listing a peer today. Removing the phone deletes both, and the key
   stops working at once.
2. **Peer signing session.** A new table, `PeerSigning (Nonce, AuthorityId, PeerId, SignerKey, Digest,
   Signature)`. Its own check requires a valid signature by a key in `AuthorityPeerKey` for a phone
   still listed in `AuthorityPeer`. It deliberately has **no** link to `AdminSigning` or
   `AdminSignature`, so it can never stand in for an officer anywhere else.
3. **Eight checks widened, nothing else.** Each write in the table above (counting the challenge's
   insert and its delete separately) becomes "an officer session that reached its threshold, **or** a
   peer signing session over the same digest". So does the staged decision notice the voter's phone
   reads (`AssociationDecision`), for the 'c' and 'a' notices only. So does retiring the voter's old
   device (the `Association` delete), and only while a challenge is open for the same voter on
   another device, so a phone can't remove a device outside a device change. All of these hold only
   while:
   - the authority's latest intake policy says re-association is automatic;
   - its latest administration needs one 'vrg' signature.

   A peer may approve, never reject. Every other table keeps accepting officer sessions only, and a new
   table accepts peers only if written to: the change is fail-closed.
4. **The serving phone runs the automatic route itself.** While it serves and the app is open, it runs
   the existing re-association pass every few minutes (and on each sync), signing with the peer key
   instead of an officer's. Requests the rules don't make automatic stay where they are today: in the
   Registration Inbox and Tasks, for an officer.
5. **Visibility.** Each approved device change records which phone approved it. The registrant's
   access history and the authority's transparency statistics show "approved automatically by
   <phone>". Authority Peers shows each phone's last automatic approval.

### Why this shape

- **Fail-closed.** Peers are accepted only where a check names them, so a forgotten table refuses a
  peer instead of trusting it. The alternative (A below) has the opposite failure mode.
- **Smallest blast radius.** A stolen serving phone can approve device changes for registered voters
  while the policy is automatic. It can't register voters, change policy, approve elections or touch
  keys. Removing the phone from Authority Peers revokes it.
- **Existing networks keep working.** Two new tables and eight widened checks: every existing row
  still passes, so it applies to existing networks like schema version 3 did (it becomes version 5).

## Alternatives considered

- **A. An "automation key" as a second key of an officer.** It reuses the officer signing path, but
  that path is accepted by every 'vrg' table. Excluding the automation key would mean adding an
  exclusion to every other table, now and in future. A missed table would trust it. Not recommended.
- **B. Keep it manual, but batch it.** No schema change: the officer approves all pending automatic
  changes with one fingerprint per batch. Simpler and safe, but still needs an officer to open the
  app, which is the problem the docs' automation solves.

## Decisions needed

1. **Signer model:** the dedicated peer key and peer sessions above (recommended), or alternative B
   (batching, no schema change)?
2. **Which phones may sign:** only an officer's own phone that serves the authority (recommended: it
   already holds the intake key needed to read and match registration codes), or any listed phone (then
   each serving phone needs its own intake key too: a bigger change)?
3. **Authorities with a 'vrg' threshold above 1:** peers don't act there and changes stay co-signed by
   officers (recommended), or a peer's signature counts as one of the required signatures?
4. **Key storage:** a hardware key with no fingerprint (recommended), or a key that asks for the phone's
   screen lock once per app start?
5. **Key lifetime:** the key lasts until the phone is removed from Authority Peers (recommended), or it
   also expires after a set time (e.g. 30 days) and must be renewed by an officer?
6. **Scope:** only device changes for voters who are already registered (today's automatic route,
   recommended), or also first-time device association at registration?

## Built on `feat/peer-device-approvals` (all recommended choices)

| Piece | State |
|---|---|
| Schema version 5: `AuthorityPeerKey`, `PeerSigning`, eight widened checks | built; real-schema specs PS1–PS4 pass (PS1 retires the voter's earlier device) |
| Engine: peer signer, recording and revoking a phone's key, per-phone approval activity | built and tested |
| Phone: its own no-fingerprint key, recorded when it starts serving (one officer prompt) | built and tested |
| Phone: the serving pass every 3 minutes while the app is open | built and tested |
| Authority Peers: what each phone approved | built |
| A voter's access history: "Device …x approved automatically by phone …y" (from the device's `Association` signer and the phone's `PeerSigning` rows, kept after removal) | built and tested |
| vt: `set-reassociation-mode`, `serve-authority --approve-device-changes`, `serving-pass` | built; the loopback rig drives the route end to end and passes: a new device re-associates with another voter's code, `serving-pass` alone approves it and retires the old device |
| Schema upgrade harness, full suites, the loopback rig | pass (engine 4253, CLI 540, workflows 356, Authority 5546, Voter 3633, harness 6; rig: the other 13 cases, and the automatic case rerun alone after its fix) |
| A check on phones | waiting; phones need the founder |

Not in this branch: the transparency statistics don't count automatic approvals separately.

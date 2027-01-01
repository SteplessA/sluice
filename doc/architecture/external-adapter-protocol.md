# External Adapter Protocol

This document defines how a host process and an out-of-process external software adapter exchange messages. The transport is stdio with newline-delimited UTF-8 JSON (NDJSON); the message contract is transport-neutral so a later HTTP or socket transport can reuse it. The host-side proxy implements `CapabilityProvider` from `src/manifest.ts`, so the kernel core never sees a process boundary.

## 1. Framing

- One JSON object per line, terminated by `\n`, UTF-8, no BOM, no pretty printing, no embedded raw newlines.
- Maximum frame size: `64 KiB`. A longer line closes the adapter stream as a protocol error.
- Maximum data in-flight requests per adapter process: `64`. A request exceeding the limit is rejected before sending with `ADAPTER_BUSY`.
- Child `stdout` carries protocol frames only; all human diagnostics go to `stderr`, which the host captures and redacts before any operator-facing output.
- Every frame is a plain JSON object with integer `v: 1`.

```json
{"v":1,"id":"req-1","op":"read_entity","params":{"ref":{"adapterId":"campus-course","entityType":"course","entityId":"c-1"},"principal":{"id":"owner-1","role":"owner","scopes":["campus:course"]}}}
{"v":1,"id":"req-1","ok":true,"result":{"snapshot":{"ref":{"adapterId":"campus-course","entityType":"course","entityId":"c-1"},"version":2,"ownerId":"owner-1","scope":"campus:course","data":{},"observedAt":"2026-09-07T08:00:00.000Z"}}}
```

| Kind | Shape | Direction |
|---|---|---|
| Request | `{ v: 1, id, op, params }` | Host → adapter |
| Response | `{ v: 1, id, ok, result?, error? }` | Adapter → host |
| Notification | `{ v: 1, op, params }` (no `id`) | Either direction |

`error` uses `{ code, message }` with a short, non-sensitive message. Stack traces, file contents, and secrets never cross the boundary. A response with `ok: true` carries no `error`; `ok: false` carries `error` and no `result`.

## 2. Adapter Identity and Registration

The host reads an `adapters.json` registration file in `dataDir` (or an equivalent programmatic config). Each entry declares:

| Field | Meaning |
|---|---|
| `adapterId` | Unique safe identifier matching `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`; also names the adapter's data subdirectory. |
| `command` | Absolute executable path or a name from a host-configured executable allowlist. Never passed through a shell. |
| `args` | Fixed argument array; no operator input is interpolated. |
| `envAllowlist` | Environment variable names forwarded to the child; `SLUICE_INTEGRITY_KEY` is never forwarded. |
| `executeTimeoutMs` | Default execution deadline (see §7). |
| `capabilities` | Optional expected capability set asserted during handshake. |

The adapter owns only `<dataDir>/adapters/<adapterId>/`. The host checks path containment for every path-like value and rejects `..`, absolute escapes, and symlinks that leave that directory.

## 3. Handshake and Capability Declaration

1. Host spawns the child with `stdio: ['pipe', 'pipe', 'pipe']`, `shell: false`.
2. Host sends `init` with `{ protocol: 'sluice-adapter/1', hostVersion, dataDir: <adapter subdir>, config }`.
3. Child replies with `ready` carrying `{ adapterId, adapterVersion, protocolVersion: 1, capabilities, entities, versionGuarantee, limits }`.
4. Host verifies `adapterId`, `protocolVersion`, capabilities, and declarations against registration, then sends `list_manifests`.
5. Child returns the full `readonly ActionManifest[]` array, validated with the same rules as an in-process adapter.

| `ready` field | Shape | Rule |
|---|---|---|
| `capabilities` | `{ readEntity, execute, cancel, heartbeat, enumerate, scanDue }` | `readEntity` and `execute` are required booleans `true`; the other four are booleans truthfully declaring optional operations |
| `entities` | `readonly string[]` | Entity types served; must cover every manifest `targetEntity.entityType` |
| `versionGuarantee` | per entity type: `'native' \| 'observed' \| 'none'` | Drives read/write policy in §5 |
| `limits` | `{ maxPageSize, maxScanCandidates }` | Positive integers within the protocol caps: page `1..64`, scan candidates `1..256` |

No data request is sent before `ready` and `list_manifests` succeed. A handshake failure closes the child and surfaces `HANDOVER / ADAPTER_UNAVAILABLE` (or startup failure when no adapter can serve registered manifests). `capabilities` must agree with the registration's expected set when that set is declared.

## 4. Operations

The wire surface has four data operations plus handshake and control operations. `enumerate_entities` is a read-only preview page; `scan_due` is a read-only candidate query; both are optional and gated by `ready`.

| `op` | Params | Result |
|---|---|---|
| `init` | `{ protocol, hostVersion, dataDir, config }` | the `ready` object above |
| `list_manifests` | `{}` | `{ manifests: ActionManifest[] }` |
| `read_entity` | `{ ref: EntityRef, principal: Principal }` | `{ snapshot: EntitySnapshot \| null }` |
| `execute` | `{ actionName, args, ctx: JsonExecutionContext }` | `ActionExecutionResult` |
| `enumerate_entities` | `{ principal: Principal, entityType: string, cursor?: string, limit: number }` | `{ snapshots: EntitySnapshot[], nextCursor: string \| null }` |
| `scan_due` | `{ principal: Principal, ownerId: string, now: string, entityType: string }` | `{ candidates: DueCandidate[] }` |
| `cancel` | `{ requestId, reason }` (notification) | none |
| `ping` | `{}` | `{ ok: true }` |
| `shutdown` | `{ reason }` | `{ ok: true }` |

`DueCandidate` = `{ ref: EntityRef, dueAt: string, occurrenceKey: string | null, phase: 'quiet' \| 'open' \| 'delivered' \| null, payload: Record<string, unknown> }`. `payload` is short hint data, never authoritative state; the timer re-reads through `read_entity` before emitting an observation.

Read-only guarantees for both preview operations:

- `enumerate_entities` returns at most `limit` snapshots per page and `nextCursor` strictly advances; it is a live view, not a snapshot write. The host validates every returned `EntitySnapshot` (schema, ref matches the requested `entityType` and registered `adapterId`, non-empty `ownerId`, valid `scope`) and keeps only pages the requesting principal can see. Adapters that support only targeted reads omit `enumerate`; a host may then show only already-projected entities.
- `scan_due` returns at most `maxScanCandidates` candidates for one `(ownerId, entityType)`; it writes no entity, version, or durable reminder state. Any state change caused by a reminder is a manifest-declared action executed through `execute` under a kernel permit, or adapter-internal bookkeeping that is excluded from the entity `version` and its snapshot data.
- `scan_due` input is validated by the host (`ownerId` safe id, `now` ISO timestamp, `entityType` known). Unknown owner or malformed `now` yields an empty candidate list with no kernel state change; the host records one `BLOCKED` timer run.

`JsonExecutionContext` carries the serializable fields of `ActionExecutionContext`: `principal`, `permitId`, `proposalId`, `delegationId`, `manifestVersion`, `targetSnapshot`, `now`. The function-valued `verifyPermit()` callback is host-only and is never serialized. The host checks permit membership before dispatch and performs final acceptance after the response. A bridged adapter treats `permitId` as an opaque audit correlation identifier: it may echo it in evidence or deduplicate best-effort, and it performs no authorization check on it. In-process adapters keep their `verifyPermit` callback unchanged; the proxy synthesizes the callback for in-process parity only.

`read_entity` returns `{ snapshot: EntitySnapshot | null }` as defined in §4; the unwrapped `CapabilityProvider.readEntity` signature in [`../guides/adapter-guide.md`](../guides/adapter-guide.md) and `src/manifest.ts` remains the in-process interface the proxy adapts. `execute` returns `ActionExecutionResult` from `src/manifest.ts`. `enumerate_entities` and `scan_due` are bridged-transport protocol operations with the result shapes defined in §4, mirrored by plugin-layer `EntityEnumerator` and `DueScanner` interfaces. The adapter never receives a `KernelEvent`, the integrity key, or another principal's token.

## 5. Permit Authority and Version Guarantees

**Permit authority is host-owned.** Issuing, binding (`adapterId`, `actionName`, `manifestVersion`, `proposalDigest`; the target ref is bound through the digest), single-use consumption, and final acceptance all happen in the kernel core. The adapter's job is to report facts and results; it never holds a credential that another component could replay. Core enforcement is unchanged: `issueAndConsumePermit` sets `consumedAt` immediately, `makeExecContext` binds `verifyPermit()` to that single permit, and post-execution verification re-reads live state. Repeated use of a `permitId` fails host-side; best-effort adapter deduplication never replaces that check.

**Version guarantees bound what the protocol can prove.** Each entity type declares one guarantee at handshake:

| Guarantee | Meaning | Allowed manifests |
|---|---|---|
| `native` | The external program exposes a reliable monotonic version and conditional update; adapter CAS rejects drift | Any manifest |
| `observed` | Legacy program has no reliable version or change event; the adapter maintains an observed version from its own reads/writes | Read-only manifests and mutating manifests with `requiresApproval: true` only |
| `none` | No reliable version is available | Read-only manifests only |

The host rejects a manifest that exceeds its entity type's guarantee during handshake. For `observed` entities, every mutation carries human approval and post-execution verification still runs. `none` entities are preview-only: they appear through `enumerate_entities` and `read_entity` but gain no mutating manifests. Adapters upgrade an entity type from `observed` or `none` to `native` only by proving a reliable external version mechanism.

The protocol cannot prove that an adapter reports the truth: core `verifyAfterExecution` checks `affectedRef`, presence/absence, `ownerId`, ref equality, and `afterVersion` equality with the reported post-execution version; it does not verify a version bump, monotonicity across observations, or post-execution scope. Adapter-side CAS and host snapshot validation supply those checks where declared. Host re-reads verify adapter-internal consistency, not the state of the real world. A compromised or buggy adapter can report a consistent fiction, so trust in the adapter executable is a deployment decision made outside the protocol.

## 6. Protocol State Machine

The host models each adapter as a process with one data lane and one control lane so heartbeat observation stays responsive during long `execute` calls.

**Process states**

| State | Entry | Allowed outbound |
|---|---|---|
| `registered` | Valid `adapters.json` entry | none |
| `handshaking` | Child spawned; `init` sent within the `3 s` handshake budget | `init`, `list_manifests`, `ping` |
| `ready` | `ready` + manifests accepted | data ops, `ping`, `cancel`, `shutdown` |
| `unavailable` | EOF, crash, stale heartbeat, handshake timeout, or protocol violation | none; supervision backoff counts down |
| `restarting` | Backoff elapsed; old child reaped; fresh spawn begins | none until new handshake is `ready` |
| `failed` | Restart budget exhausted | none until an operator restarts the host |
| `stopped` | `shutdown` acknowledged or `2 s` grace expired | none; terminal until host exit |

**Request lifecycle**

`pending` → `completed` | `timed_out` | `cancelled` | `failed_closed`. On an `execute` deadline, the host sends `cancel` and waits at most `1 s`: an `ADAPTER_CANCELLED` response for that request id within the grace window moves it to `cancelled`, while a missing acknowledgement or child exit moves it to `timed_out` (the proxy resolves `ADAPTER_TIMEOUT` for both outcomes, so no permit is replayed). The host terminates the child after the grace window in both cases. A late response after either terminal state is discarded. Response rules:

- Response `id` must match exactly one pending request; the first valid response wins and completes it.
- A response for an unknown, already completed, cancelled, or timed-out `id` is a late or duplicate frame: the host logs a redacted counter, discards the frame, and does not change state. Persistent out-of-order or unknown-id responses count as a protocol violation after `3` occurrences in one process lifetime and trigger restart.
- A response with `ok: false` completes the request as failed and is mapped to the adapter error code; it does not retry.
- EOF or crash while requests are pending moves those requests to `failed_closed`; the proxy reports `ADAPTER_UNAVAILABLE`.
- The host never reuses a request `id` within one process lifetime.

**Control and concurrency rules**

- Data ops (`read_entity`, `execute`, `enumerate_entities`, `scan_due`) are capped at `64` in flight; control ops (`ping`, `cancel`, `shutdown`) are exempt from that cap and are answered promptly even while an `execute` is running. The adapter must service `ping` concurrently with long executions.
- `cancel` is advisory and carries `{ requestId, reason }`. The adapter acknowledges by completing the original request with `ADAPTER_CANCELLED` or by exiting; the host never waits beyond the `1 s` grace window.
- `execute` is never automatically retried, because a permit authorizes exactly one execution. `read_entity` may be retried once before a write-ahead intent is persisted.
- `shutdown` is sent while a live child exists; the adapter reaches `stopped` on acknowledgement, or the host terminates a child that ignores it after the `2 s` grace window.

**Restart policy**

- Backoff starts at `500 ms` and doubles per consecutive failure, capped at `30 s`; the counter resets after `30 s` of stable `ready` state.
- Maximum `5` consecutive restart failures move the adapter to `failed`; an operator restarts the host to retry. Pending proposals survive because they live in the kernel snapshot.
- Every restart performs the full handshake and reconciliation before serving new requests; no interrupted request, permit, or mutation is replayed.

## 7. Limits, Timeouts, and Retries

| Deadline | Default | On expiry |
|---|---|---|
| `init` + `list_manifests` | `3 s` | Close child; startup reports adapter unavailable |
| `read_entity` | `2 s` | Proxy fails the read with `ADAPTER_TIMEOUT`; core records `HANDOVER / UPSTREAM_READ_FAILED`; no permit is created |
| `execute` | Manifest/host default `10 s` | Send `cancel`, then terminate after a `1 s` grace window; an `ADAPTER_CANCELLED` ack moves the request to `cancelled`, a missing ack to `timed_out`, and the proxy returns `ADAPTER_TIMEOUT` for both; the core reconciles live state into `HANDOVER` (`EXECUTION_UNCERTAIN` in direct mode when changed or unreadable; approval mode keeps the adapter error) |
| `enumerate_entities` | `2 s` per page | Page fails with `ADAPTER_TIMEOUT`; the view keeps the pages already validated and reports the adapter as partial |
| `scan_due` | `2 s` | Tick skips this adapter's candidates, records one `skippedAdapters` entry `ADAPTER_TIMEOUT` in `GenericTimerTickReport`, and creates no kernel run, observation, or permit |
| Heartbeat `ping` | Every `5 s`, stale at `15 s` | Terminate child and enter supervised restart; no automatic execution replay |
| `shutdown` | `2 s` | Terminate child |

**No automatic `execute` retry.** `read_entity`, `enumerate_entities`, and `scan_due` are read-only and may retry once on timeout before any write-ahead intent exists.

**Skipped adapters stay in the host report.** When a tick skips an adapter — `ADAPTER_TIMEOUT`, `ADAPTER_UNAVAILABLE`, or an invalid upstream read — the host lists it in `GenericTimerTickReport.skippedAdapters` next to `scannedAdapters` and `records`. A skipped adapter creates no kernel event, run record, observation, or permit, so the hash-chained run log contains only the kernel events the timer actually processed; the skip itself is a host-level report.

## 8. Restart and Offline Behavior

- On unexpected EOF, crash, stale heartbeat, or handshake failure, the proxy marks the adapter `unavailable`. Subsequent `read_entity` calls throw a proxy error, which `readLiveEntity` turns into `HANDOVER / UPSTREAM_READ_FAILED` (or `UPSTREAM_READ_INVALID` for a malformed snapshot). Subsequent `execute` calls return `{ ok: false, errorCode: 'ADAPTER_UNAVAILABLE' }`; `reconcileFailure` then re-reads through the unavailable proxy, so direct mode reports `HANDOVER / EXECUTION_UNCERTAIN` (uncertain, `pointInTime: false`) and approval mode preserves `ADAPTER_UNAVAILABLE`. A read-only manifest without a target returns `HANDOVER / ADAPTER_UNAVAILABLE` directly.
- A restarted adapter re-reads its own durable files and reports current versions. The host reconciles enumerable entity types against the kernel snapshot and surfaces divergences via `HANDOVER / host.reconciliation`, both at startup and after a restart. Entity types without enumeration keep their last projection and detect drift on the next live read or post-execution verification.
- Pending proposals survive adapter restarts (they live in the kernel snapshot). On confirmation of a mutating proposal, the kernel re-checks the live adapter version before issuing a fresh permit; a stale proposal still yields `BLOCKED / STALE_ENTITY_VERSION`. Read-only proposals answer from the current live state.
- A host `shutdown` sends `shutdown` to every live child, waits at most `2 s` for acknowledgement, and terminates any remaining child before releasing `.host.lock`.

## 9. Contract Test Surface

The shared contract suite runs the same cases against in-process and bridged adapters, and against both reference domains:

1. `list_manifests` schema equality, `read_entity` shape/version monotonicity, and enumeration page bounds.
2. Direct action success, CAS version conflict, ownership/scope denial, approval-required proposal flow, and permit authority (opaque correlation only; repeated `permitId` rejected host-side).
3. Timeout, cancel, EOF crash, supervised restart, stale pending proposal after restart, and the offline `HANDOVER` classification in §8.
4. Version guarantee tiers: `observed` admits only read-only plus approval-required manifests; `none` admits read-only only.
5. `scan_due` read-only guarantee: entity version and durable snapshot data are unchanged before and after a scan.
6. Boundary rejections: oversized frame, malformed JSON, unknown `op`, late/duplicate response, unexpected `error` payload, path escape, and forbidden environment variable.

The protocol codec, child runtime, host-side proxy and supervisor, together with the registration, handshake and registry modules, are implemented in [`sluice-examples`](https://github.com/SteplessA/sluice-examples) under `src/adapters/` and `src/entrypoints/`.

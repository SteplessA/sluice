# Result codes reference

Each `RunRecord` carries one terminal and one `code`. This page groups the codes by terminal.

## SILENT

| Code | When |
|---|---|
| `DUPLICATE_IDEMPOTENCY_KEY` | Same `(principalId, idempotencyKey)` and same payload seen before |
| `NO_STATE_CHANGE` | Quiet observation repeats the current version with identical data |
| `STALE_OBSERVATION` | Observation carries an older version than the stored snapshot |
| `QUIET_HOURS` | Proactive notification falls inside quiet hours; fact is still recorded |
| `DUPLICATE_REPORT` | `reportKey` was already delivered today |
| `INTERRUPTION_BUDGET_EXHAUSTED` | Daily proactive notification limit reached |
| `DELEGATION_ALREADY_REVOKED` | Delegation revocation repeated for an already-revoked delegation |

## COMMIT

| Code | When |
|---|---|
| `EXECUTED` | Direct action executed (read-only queries also return frozen data via `ingestWithOutput`) |
| `PROPOSAL_EXECUTED` | Approved proposal executed and verified (approved read-only queries also return data via `ingestWithOutput`) |
| `OBSERVATION_RECORDED` | Observation recorded quietly |
| `OBSERVATION_NOTIFIED` | Observation recorded and the notification window is open |
| `DELEGATION_GRANTED` | Owner granted an expiring, scoped delegation |
| `DELEGATION_REVOKED` | Granting owner revoked an active delegation |

## DEFERRED

| Code | When |
|---|---|
| `MANIFEST_REQUIRES_APPROVAL` | Manifest declares `requiresApproval: true` |
| `IRREVERSIBLE_ACTION` | Manifest reversibility is `irreversible` |
| `HIGH_IMPACT_ACTION` | Manifest impact is `high` |
| `LOCKED_ENTITY` | Target entity reports `locked: true` |
| `PROPOSAL_ALREADY_PENDING` | An identical proposal is already pending; returns the existing `proposalId` (this includes a pending proposal past its `expiresAt`) |
| Custom | Any `require_approval` outcome from a configured `policyEvaluator`, with its code and reason |

## HANDOVER

| Code | When |
|---|---|
| `UPSTREAM_READ_FAILED` | Adapter read threw during request or confirmation |
| `UPSTREAM_READ_INVALID` | Adapter read returned a malformed snapshot or mismatched ref |
| `ADAPTER_THREW` | Adapter `execute` threw |
| `ADAPTER_INVALID_RESULT` | Adapter `execute` returned a malformed result |
| `EXECUTION_FAILED` | Adapter declined and left `errorCode` unset |
| `EXECUTION_UNCERTAIN` | Direct action failed and reconciliation found external state changed |
| `VERIFICATION_FAILED` | Post-execution state did not match the manifest contract |
| `INTENT_PERSISTENCE_FAILED` | Write-ahead save failed; draft discarded, external software untouched |
| `ACTION_BUDGET_EXHAUSTED` | Daily action budget reached for this principal |
| `INTERNAL_ERROR` | Unexpected kernel error; any `executing` proposal transitions to redacted `uncertain` |
| Adapter codes | Any `errorCode` returned by the adapter, such as `TODO_LOCKED`, `TODO_NOT_FOUND`, `TODO_ALREADY_EXISTS`, `TODO_OWNER_MISMATCH`, `TODO_VERSION_CONFLICT`, `COURSE_VERSION_CONFLICT`, `COURSE_STORAGE_CONFLICT`, `TODO_STORAGE_CONFLICT`, `MISSING_PERMIT` |

## BLOCKED

### Envelope and routing

| Code | When |
|---|---|
| `UNKNOWN_EVENT_KIND` | Event `kind` is outside the five supported kinds |
| `INVALID_EVENT` | Event payload has no plain-JSON fingerprint (for example non-plain JSON) |
| `INVALID_EVENT_TIME` | Event timestamp is more than 5 minutes ahead of kernel time |
| `IDEMPOTENCY_KEY_CONFLICT` | Same key reused with a different payload |
| `UNKNOWN_ACTION` | Adapter or action is not registered |

### Permission and target

| Code | When |
|---|---|
| `SCOPE_DENIED` | Principal's grants cover a different scope, entity scope differs from the manifest scope, or delegated scopes exceed the owner's grants |
| `ROLE_DENIED` | Principal role is outside `allowedRoles`, non-owner attempted to grant a delegation, or requester role changed before confirmation |
| `ENTITY_NOT_FOUND` | Target entity is absent |
| `ENTITY_ALREADY_EXISTS` | Creation action (`mode: 'create'`) found the target entity already present |
| `ENTITY_OWNER_MISMATCH` | Principal or observation owner differs from the entity owner and holds no active delegation for the action |
| `ENTITY_OWNERSHIP_CONFLICT` | Observation changes the owner or scope of an existing entity |
| `APPROVAL_UNAUTHORIZED` | Approver is not an authorized owner for the proposal, or caller is not the granting owner revoking a delegation |
| `APPROVAL_INSUFFICIENT` | Policy asks for confirmation but the manifest floor does not apply |

### Delegation

| Code | When |
|---|---|
| `INVALID_DELEGATION` | Delegation grant has a malformed recipient, self-delegation, invalid scope/action tokens, non-future `expiresAt`, or blank `reason` |
| `DELEGATION_NOT_FOUND` | Delegation revocation named an unknown `delegationId` |

### Argument validation

| Code | When |
|---|---|
| `INVALID_ARGS` | `args` is not a plain JSON object |
| `RESERVED_ARG_KEY` | Argument uses a reserved object key |
| `UNEXPECTED_ARG` | Argument key not declared in the manifest |
| `MISSING_ARG` | Declared parameter missing |
| `INVALID_ARG_TYPE` | Value type differs from the manifest |
| `ARG_OUT_OF_RANGE` | Value is outside declared bounds |
| `ARG_NOT_IN_ENUM` | Value is outside the declared enum |
| `INVALID_TARGET_ID` | Target identifier parameter is missing or unsafe |

### Policy

| Code | When |
|---|---|
| `POLICY_EVALUATOR_ERROR` | Policy evaluator threw |
| `POLICY_INVALID_DECISION` | Evaluator returned an unsupported structure or a promise |
| `POLICY_INVALID_TTL` | `ttlMs` is not a positive finite number |
| Custom | Any `deny` outcome from the evaluator, with its code and reason |

### Proposal integrity and lifecycle

| Code | When |
|---|---|
| `PROPOSAL_NOT_FOUND` | Unknown `proposalId` |
| `PROPOSAL_ALREADY_RESOLVED` | Proposal has left the pending state (also used with `HANDOVER` when status is `executing` or `uncertain`) |
| `PROPOSAL_REJECTED` | Human rejected the proposal |
| `PROPOSAL_EXPIRED` | Approval arrived after `expiresAt` on kernel time; the proposal becomes `expired` (until a decision arrives it stays `pending`) |
| `STALE_EPOCH` | Proposal was superseded by a newer turn epoch |
| `STALE_ENTITY_VERSION` | Live entity version differs from the expected version for a mutating proposal; proposal superseded |
| `TARGET_DELETED` | Target entity was deleted before confirmation; proposal superseded |
| `MANIFEST_VERSION_CHANGED` | Action manifest version changed; proposal superseded |
| `MANIFEST_SCOPE_CHANGED` | Action manifest scope changed; proposal superseded |
| `MISSING_CONFIRMATION_DIGEST` | Approval did not name the proposal digest |
| `INVALID_CONFIRMATION_DIGEST` | Digest is not 64 lowercase hex characters |
| `DIGEST_MISMATCH` | Named digest differs from the proposal digest; proposal stays pending |
| `TAMPERED_PROPOSAL` | Stored proposal fields differ from the stored digest; proposal becomes `failed` |
| `INVALID_DECISION` | Decision value is not `approve` or `reject` |
| `PERMIT_ALREADY_ISSUED` | Proposal already holds a permit |

### Observation validation

| Code | When |
|---|---|
| `INVALID_OBSERVATION` | Reference, scope or data is malformed |
| `INVALID_OBSERVATION_DATA` | `data` is not a plain object |
| `INVALID_VERSION` | `observedVersion` is not a non-negative integer |
| `MISSING_EVIDENCE` | `evidenceId` is blank |
| `VERSION_DATA_CONFLICT` | Same version reported with different data |

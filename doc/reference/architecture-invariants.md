# Architecture invariants

`tests/architecture_guards.test.ts` checks the design boundaries automatically. The suite discovers every file under `src/` at runtime, so new modules join the checks immediately.

## Source classification

Every `src/**/*.ts` file is either kernel core or a sample plug-in, and a file belongs to exactly one class. The kernel core is the fixed set of 26 modules pinned by the baseline digests, including `index.ts` and `kernel.ts`. The remaining modules are the three sample adapters under `src/adapters/` — `file_store.ts`, `reminder_window.ts` and `todo_adapter.ts` — listed in `PLUGIN_FILES`.

## Vocabulary boundary

The kernel core stays domain-agnostic and channel-agnostic. The guard scans identifiers (split on camelCase, PascalCase and snake_case boundaries) and string literals in every core file for business-domain and chat-platform terms:

- Education and time-domain: `course`, `semester`, `schedule`, `timetable`, `calendar`, `bell`, `todo`, and their Chinese equivalents.
- Chat platforms and bot frameworks: `email`, `wechat`, `weixin`, `wecom`, `feishu`, `lark`, `telegram`, `discord`, `slack`, `qq`, `astrbot`, `maibot`, `onebot`, `napcat`, `dingtalk`, `whatsapp`, `imessage`, `matrix`, `signal`, `teams`, `line`, and Chinese brand names.

Comments are ignored by the vocabulary scan; the self-check confirms that compound identifiers and quoted strings are visible to the scanner.

## Dependency direction

- Core files import only other core files inside `src/`; the guard resolves relative `.js` imports to their `.ts` source and confirms that core files import core modules only.
- Every import in `src/` is either relative or an allowlisted `node:` built-in, and each module's built-ins are declared in the guard's `NODE_ALLOWLIST` table. Core runtime access is limited to three files:

| File | Allowlisted Node built-ins |
|---|---|
| `store.ts` | `node:fs/promises`, `node:crypto`, `node:path` |
| `file-io.ts` | `node:fs/promises`, `node:crypto`, `node:path` |
| `kernel.ts` | `node:crypto` |

  The sample adapters declare only their own built-ins: `file_store.ts` uses `node:fs/promises`, `node:crypto` and `node:path`, `reminder_window.ts` uses `node:crypto`, and `todo_adapter.ts` needs no Node built-ins. Hosts, the CLI, the Web console, the adapter bridge and the bridged reference adapters live in [`sluice-examples`](https://github.com/SteplessA/sluice-examples).

- `process` is reachable only from the files listed in `PROCESS_FILES`: the persistence store (`store.ts`), which reads lock metadata.
- Dynamic imports use literal specifiers. No `src/` file uses `import.meta`; tests use it to locate the project root.

## Closed terminals

- `TERMINALS` equals `['SILENT', 'COMMIT', 'DEFERRED', 'HANDOVER', 'BLOCKED']` with five unique entries.
- Every terminal is emitted by at least one core handler.

## Module size budget

Every file under `src/` stays within 350 lines, keeping responsibilities focused and readable.

## Zero runtime dependencies

`dependencies`, `optionalDependencies` and `peerDependencies` in `package.json` are all empty. Node built-ins and the pure TypeScript SHA-256 implementation cover everything the kernel needs.

## Package self-containment

Every file under `src/` stays inside the package. The guard strips comments and confirms that module code has no import that climbs out of `src/`, no string literal that names a machine-specific root (a drive letter, `/Users/`, `/home/` or `~/`), and no parent-directory path literal such as `'..'`, so the package runs the same everywhere once installed.

## Running the guard

```bash
pnpm test                      # includes the architecture guard suite
pnpm exec vitest run tests/architecture_guards.test.ts   # guard only
```

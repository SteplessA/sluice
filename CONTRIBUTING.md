# Contributing to sluice

Thank you for helping build a safe, general foundation for connecting agents to real-world software. This project is licensed under [AGPL-3.0-only](LICENSE); contributions are offered under the same license.

## Development workflow

```bash
pnpm install
pnpm verify   # typecheck, test typecheck, build, full test suite
```

`pnpm verify` is the local gate, and CI runs the same command read-only on Node 24. Every pull request includes a passing `pnpm verify` and a focused test covering the behavior it introduces or changes. There is no CLA, no sign-off requirement and no form to fill in: open a pull request and describe what it changes.

## Architecture commitments

- The kernel core stays domain-agnostic, channel-agnostic and runtime-agnostic. External software connects through capability adapters, and entry points submit events carrying an explicit `Principal`.
- `tests/architecture_guards.test.ts` checks the vocabulary boundary, dependency direction, Node built-in allowlist, closed five-terminal set, 350-line module budget, zero runtime dependencies and package self-containment.
- Adapters serve as external plug-ins: the kernel ships three sample adapters (`file_store`, `reminder_window`, `todo_adapter`) under `src/adapters/`, while demos, hosts, the CLI, the Web console and bridged reference adapters live in [`sluice-examples`](https://github.com/SteplessA/sluice-examples).
- Public values are deep-frozen; persisted snapshots are validated on load; mutations carry a one-time `ActionPermit` and post-execution verification.

## Coding style

- TypeScript with strict settings, ES modules and `.js` specifiers in relative imports.
- Keep new core modules focused and within the line budget; prefer small, well-named helpers.
- Write docstrings, comments, test names and output strings in affirmative, open language that states the intended guarantee.
- Development documentation is in English; Chinese developer documentation lives under `doc/zh/`, organized by category.

## Proposing a change

1. Open an issue describing the external software, entry point or kernel guarantee involved.
2. For new capabilities, declare an `ActionManifest` with explicit `params`, `defaultScope`, `allowedRoles`, `verifyMode` and `requiresApproval`.
3. Add end-to-end tests that exercise the closed terminal set and persistence across restarts where applicable.
4. Update `README.md`, `doc/` and `doc/zh/` when public contracts or developer workflows change.
5. Open a pull request with the motivation, the contract changes and the verification results.

## Responsible disclosure

See [SECURITY.md](SECURITY.md) for reporting vulnerabilities in approval, authorization or persistence.

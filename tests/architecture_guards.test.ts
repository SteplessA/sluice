import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TERMINALS } from '../src/ir.js';

const ROOT = resolve(import.meta.dirname, '..');
const SRC = join(ROOT, 'src');

/**
 * Architecture invariants.
 * The kernel core stays domain-agnostic, channel-agnostic and runtime-agnostic;
 * external software plugs in through adapters, and entry points through events.
 */

/** Business-domain and chat-platform vocabulary that belongs in adapters or entry points. */
const COUPLING_TERMS = [
  'course',
  'courses',
  'semester',
  'schedule',
  'schedules',
  'scheduling',
  'timetable',
  'calendar',
  'calendars',
  'bell',
  'todo',
  'todos',
  'email',
  'wechat',
  'weixin',
  'wecom',
  'feishu',
  'lark',
  'telegram',
  'discord',
  'slack',
  'qq',
  'astrbot',
  'maibot',
  'onebot',
  'napcat',
  'dingtalk',
  'whatsapp',
  'imessage',
  'matrix',
  'signal',
  'teams',
  'line',
  '课表',
  '课程',
  '日历',
  '待办',
  '微信',
  '飞书',
  '钉钉',
  '日程',
  '邮件',
  '闹钟',
  '排课',
  '教室',
];

/** Sample adapters that sit alongside the kernel core. */
const PLUGIN_FILES = ['adapters/file_store.ts', 'adapters/reminder_window.ts', 'adapters/todo_adapter.ts'];

/** Kernel core files (sorted). */
const PHASE1_CORE_FILES = [
  'action-handler.ts',
  'authority.ts',
  'chain.ts',
  'decision-handler.ts',
  'delegation.ts',
  'events.ts',
  'execution-approval.ts',
  'execution.ts',
  'fingerprint.ts',
  'index.ts',
  'ir.ts',
  'kernel.ts',
  'ledger.ts',
  'live-read.ts',
  'manifest.ts',
  'observation-handler.ts',
  'param-spec.ts',
  'policy.ts',
  'run-log.ts',
  'runtime.ts',
  'sha256.ts',
  'snapshot-checks.ts',
  'snapshot.ts',
  'store.ts',
  'values.ts',
] as const;

/** LF-normalized SHA-256 baseline digests for the kernel core. */
const CORE_BASELINE_SHA256: Readonly<Record<string, string>> = {
  'action-handler.ts': 'd548e1ebadbc41fc21c13be7f58175b44f8f933acbab42b4dc0da8cf4cb538c4',
  'authority.ts': '6142468333e86a164d8ba9c74123417d5750b0f1ab165d57271910bc9b7ee3f5',
  'chain.ts': '82eb0c07c0b308b7447cd95ab5592166021c92a50a1542a97f0c68c210a388c5',
  'decision-handler.ts': '70818650dbb328363597e75be08bd3ab89d672be67c74515cdc996fc7ab2a59f',
  'delegation.ts': 'e207180a2b667796e03c8f2b92007e19a14fb91c339d39e5cc5332f0b0dd134c',
  'events.ts': '1703a0fce641ea72f7e517d2a25aed74b7c99e9e7f240a3f92767936d631b517',
  'execution-approval.ts': '9f3316bd93b16d5e2ce0475e22c402605b51c6a06508418818d9a75007f33b0d',
  'execution.ts': 'a07dd618900ebb3af879aa40a2465a1f35c8f078e35b857ceaa2c130887b6a41',
  'fingerprint.ts': '66e5a0ed436fe1903f65adcf3be0426edb915e3377e8b12f5c070c9bfa5aeab7',
  'index.ts': '8f94cbe985a980f0489894bc5bbe1eedeaffcdd365d42b56e39fbcd31e6f96cb',
  'ir.ts': 'aad7610cf23e82e0803d252416d20beed0f208ff68486cfcdfd0724263ee3196',
  'kernel.ts': '6ea4ba4aacb5f768e31b31ae9e88851d931529e5067b3e7c1ee4b7793b7588ac',
  'ledger.ts': 'cfaa8fd9b93a76071ffcb88c2458d9c62610decab6b971978cc0f7411a9fa14f',
  'live-read.ts': '4ff2234e63933866aa90ba0f258a698b313c1c63c2c005ba9695570aadc1a1cb',
  'manifest.ts': 'e592b08f3940b93325596928cc4e3e7a60a7889155585fed56e5b698740cd21e',
  'observation-handler.ts': '172f0e4a94190bb6f1ee661992a02f1594bc3b75506ef65ac9543cf1ad91adf1',
  'param-spec.ts': '276c769ea2c8d838310709e23eb507814c0fdc839315525ac9eb7566794dfa2b',
  'policy.ts': '69b23412305853d9c73d780268937d774054286262a1709529b0204413f72c2d',
  'run-log.ts': '6049545b7ee20b31e9e7a101cace34ddd64ca0d8919641a98facf0b95b5db03e',
  'runtime.ts': 'e556b388eb8635c561ffeb96c50adaaa582f23971a4c4131036e8029d8f7c46e',
  'sha256.ts': 'f67f11a9375921af5c6449a22ef1810a95f13487d8f1d3ddb2297e89942aae52',
  'snapshot-checks.ts': 'a3df80cd05444609e48f87c9a46a55f69ab5fe15385a691d7b7ebf777f67a121',
  'snapshot.ts': '84886e8205568e9bf884cd02dc7ea93a93c13d4d126344c5778129c075eae19f',
  'store.ts': '318b0c6055a9d6f89bc2ffe8f586b4529046c753e33ea8cb8122d2bd8b2664a0',
  'values.ts': '2ab92b4be7b2587218514885f84ce8e0092a10ab3d60df501d6dcefb2f701549',
};

/** Node runtime access is scoped to persistence, the kernel entry module and the file-backed sample adapters. */
const NODE_ALLOWLIST: Readonly<Record<string, readonly string[]>> = {
  'store.ts': ['node:fs/promises', 'node:crypto', 'node:path'],
  'kernel.ts': ['node:crypto'],
  'adapters/file_store.ts': ['node:crypto', 'node:fs/promises', 'node:path'],
  'adapters/reminder_window.ts': ['node:crypto'],
};

/** Files that may touch process-level Node globals. */
const PROCESS_FILES = ['store.ts'];

const MAX_SOURCE_LINES = 350;

function stripComments(source: string): string {
  let out = '';
  let i = 0;
  let mode: 'code' | 'single' | 'double' | 'template' | 'line' | 'block' = 'code';
  while (i < source.length) {
    const ch = source[i] ?? '';
    const next = source[i + 1] ?? '';
    if (mode === 'code') {
      if (ch === '/' && next === '/') {
        mode = 'line';
        i += 2;
      } else if (ch === '/' && next === '*') {
        mode = 'block';
        i += 2;
      } else if (ch === "'") {
        mode = 'single';
        out += ch;
        i += 1;
      } else if (ch === '"') {
        mode = 'double';
        out += ch;
        i += 1;
      } else if (ch === '`') {
        mode = 'template';
        out += ch;
        i += 1;
      } else {
        out += ch;
        i += 1;
      }
    } else if (mode === 'line') {
      if (ch === '\n') {
        mode = 'code';
        out += ch;
      }
      i += 1;
    } else if (mode === 'block') {
      if (ch === '*' && next === '/') {
        mode = 'code';
        i += 2;
      } else {
        i += 1;
      }
    } else {
      out += ch;
      if (ch === '\\') {
        out += next;
        i += 2;
      } else {
        if ((mode === 'single' && ch === "'") || (mode === 'double' && ch === '"') || (mode === 'template' && ch === '`')) {
          mode = 'code';
        }
        i += 1;
      }
    }
  }
  return out;
}

/** Splits identifiers on camelCase, PascalCase and snake_case boundaries and lowercases each word. */
function wordsOf(source: string): string[] {
  const words = source.match(/[A-Za-z]+/g) ?? [];
  return words.flatMap((word) =>
    word
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .split(' ')
      .filter(Boolean)
      .map((token) => token.toLowerCase()),
  );
}

function findCouplingTerms(source: string): string[] {
  const rawCode = stripComments(source);
  const code = rawCode.toLowerCase();
  const tokens = wordsOf(rawCode);
  const pairs = new Set<string>();
  for (let i = 0; i + 1 < tokens.length; i += 1) pairs.add(`${tokens[i]}${tokens[i + 1]}`);
  const hits: string[] = [];
  for (const term of COUPLING_TERMS) {
    if (/[^a-z]/.test(term)) {
      if (code.includes(term)) hits.push(term);
    } else if (tokens.includes(term) || pairs.has(term)) {
      hits.push(term);
    }
  }
  return hits;
}

function importSpecifiers(source: string): string[] {
  const code = stripComments(source);
  const found = new Set<string>();
  const patterns = [
    /\bfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /^\s*import\s+['"]([^'"]+)['"]/gm,
  ];
  for (const pattern of patterns) {
    for (const match of code.matchAll(pattern)) {
      if (match[1]) found.add(match[1]);
    }
  }
  return [...found];
}

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      out.push(...listSourceFiles(full));
    } else if (name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

const SRC_FILES = listSourceFiles(SRC)
  .map((full) => relative(SRC, full).split(sep).join(posix.sep))
  .sort();
const CORE_FILES = SRC_FILES.filter((file) => !PLUGIN_FILES.includes(file));

function readSrc(relPath: string): string {
  return readFileSync(join(SRC, relPath), 'utf8');
}

function lineCount(source: string): number {
  const normalized = source.replace(/\r?\n$/, '');
  return normalized.length === 0 ? 0 : normalized.split(/\r?\n/).length;
}

function sha256Normalized(source: string): string {
  return createHash('sha256').update(source.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

describe('architecture invariants', () => {
  it('classifies every source file as kernel core or an external plug-in', () => {
    expect(SRC_FILES.length).toBeGreaterThan(0);
    for (const file of SRC_FILES) {
      const isCore = CORE_FILES.includes(file);
      const isPlugin = PLUGIN_FILES.includes(file);
      expect(isCore !== isPlugin, `${file} has exactly one classification`).toBe(true);
    }
    // Every core source is auto-discovered, so new modules join the invariants immediately.
    expect(CORE_FILES).toContain('index.ts');
    expect(CORE_FILES).toContain('kernel.ts');
    expect(CORE_FILES.every((file) => !PLUGIN_FILES.includes(file))).toBe(true);
  });

  it('pins the 25 kernel core files and their LF-normalized SHA-256 baseline', () => {
    expect(CORE_FILES).toEqual(PHASE1_CORE_FILES);
    expect(Object.keys(CORE_BASELINE_SHA256)).toEqual(PHASE1_CORE_FILES);
    for (const file of PHASE1_CORE_FILES) {
      expect(sha256Normalized(readSrc(file)), `${file} matches its baseline digest`).toBe(
        CORE_BASELINE_SHA256[file],
      );
    }
  });

  it('keeps the kernel core domain-agnostic and channel-agnostic', () => {
    // Guard self-check: compound identifiers and quoted strings are both visible to the scanner.
    expect(findCouplingTerms('const wechatAdapter = 1;')).toEqual(expect.arrayContaining(['wechat']));
    expect(findCouplingTerms('function sendToWeChat() {}')).toEqual(expect.arrayContaining(['wechat']));
    expect(findCouplingTerms("const x = 'telegram';")).toEqual(expect.arrayContaining(['telegram']));
    expect(findCouplingTerms('// mention course only in a comment')).toEqual([]);

    for (const file of CORE_FILES) {
      expect(findCouplingTerms(readSrc(file)), `${file} keeps the core vocabulary general`).toEqual([]);
    }
  });

  it('keeps the dependency direction from core toward plug-ins', () => {
    for (const file of CORE_FILES) {
      const baseDir = dirname(file).split(sep).join(posix.sep);
      for (const spec of importSpecifiers(readSrc(file))) {
        if (!spec.startsWith('.')) continue;
        const target = posix.normalize(posix.join(baseDir, spec));
        expect(target.startsWith('../'), `${file} stays inside src`).toBe(false);
        const normalizedTarget = target.endsWith('.js') ? `${target.slice(0, -3)}.ts` : target;
        expect(PLUGIN_FILES, `${file} imports core modules only (${spec})`).not.toContain(normalizedTarget);
      }
    }
  });

  it('scopes Node runtime imports to the declared allowlist', () => {
    for (const file of SRC_FILES) {
      const specs = importSpecifiers(readSrc(file));
      const nodeSpecs = specs.filter((spec) => spec.startsWith('node:'));
      const allowed = NODE_ALLOWLIST[file] ?? [];
      expect([...nodeSpecs].sort(), `${file} uses only its declared Node built-ins`).toEqual([...allowed].sort());
    }
    for (const file of SRC_FILES) {
      // The hyphenated kind literal 'in-process' names a plug-in shape, not the Node process global.
      const code = stripComments(readSrc(file)).replace(/\bin-process\b/g, '');
      if (PROCESS_FILES.includes(file)) continue;
      expect(/\bprocess\b/.test(code), `${file} keeps runtime-agnostic module scope`).toBe(false);
    }
  });

  it('uses only relative imports or allowlisted node: built-ins across src', () => {
    for (const file of SRC_FILES) {
      for (const spec of importSpecifiers(readSrc(file))) {
        const isRelative = spec.startsWith('./') || spec.startsWith('../');
        const isNode = spec.startsWith('node:');
        expect(isRelative || isNode, `${file} imports ${spec} from src or node built-ins only`).toBe(true);
        if (isNode) expect(NODE_ALLOWLIST[file] ?? []).toContain(spec);
      }
      const code = stripComments(readSrc(file));
      // Dynamic imports and require calls use literal specifiers so the scanner can see them.
      expect(/\bimport\s*\(\s*[^'"\s)]/.test(code), `${file} uses literal dynamic import specifiers`).toBe(false);
      expect(/\bimport\s*\.\s*meta\b/.test(code), `${file} keeps module scope portable`).toBe(false);
    }
  });

  it('keeps the closed terminal set at five reachable outcomes', () => {
    expect([...TERMINALS]).toEqual(['SILENT', 'COMMIT', 'DEFERRED', 'HANDOVER', 'BLOCKED']);
    expect(new Set(TERMINALS).size).toBe(5);
    const emitted = new Set<string>();
    for (const file of CORE_FILES) {
      if (file === 'ir.ts') continue;
      const code = stripComments(readSrc(file));
      for (const terminal of TERMINALS) {
        if (new RegExp(`['"]${terminal}['"]`).test(code)) emitted.add(terminal);
      }
    }
    expect([...emitted].sort()).toEqual([...TERMINALS].sort());
    // BLOCKED may also be recorded directly by the kernel for unknown event kinds.
    expect(stripComments(readSrc('kernel.ts'))).toMatch(/result\([^)]*'BLOCKED'/);
  });

  it('keeps every source file within the line budget', () => {
    for (const file of SRC_FILES) {
      const lines = lineCount(readSrc(file));
      expect(lines, `${file} stays within ${MAX_SOURCE_LINES} lines`).toBeLessThanOrEqual(MAX_SOURCE_LINES);
    }
  });

  it('keeps runtime dependencies at zero across all dependency fields', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    };
    expect(pkg.dependencies ?? {}).toEqual({});
    expect(pkg.optionalDependencies ?? {}).toEqual({});
    expect(pkg.peerDependencies ?? {}).toEqual({});
  });

  it('keeps every source file self-contained inside the package', () => {
    for (const file of SRC_FILES) {
      const code = stripComments(readSrc(file));
      // Module code names no path that climbs out of the package or points at a machine-specific root.
      expect(/\bfrom\s*['"]\.\.\/\.\.\//.test(code), `${file} imports stay inside src`).toBe(false);
      expect(/['"`](?:[A-Za-z]:[\\/]|\/Users\/|\/home\/|~\/)/.test(code), `${file} names no machine-specific path`).toBe(false);
      // File-system code never walks up to the parent directory at runtime.
      expect(/['"`]\.\.[\\/]['"`]/.test(code), `${file} binds no parent-directory path`).toBe(false);
    }
  });
});

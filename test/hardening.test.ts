import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { maskSecretValue, parseDockerCompose } from '../src/core/envParser.ts';
import { buildTopologySnapshot, exportSanitizedEnvExample } from '../src/core/scanner.ts';
import {
  buildBatchCleanupScript,
  buildNewWorktreeCmd,
  buildWorktreeCommands,
  DEMO_BLOAT_ITEMS,
  DEMO_WORKTREES,
} from '../src/core/worktreeAndBloat.ts';
import { parsePortArg, scanLocalEnvFiles } from '../src/cli/localFiles.ts';

describe('URL credential masking', () => {
  it('masks a password-only userinfo (redis://:pw@host)', () => {
    const r = maskSecretValue('REDIS_URL', 'redis://:hunter2secret@localhost:6379/0');
    expect(r.isSecret).toBe(true);
    expect(r.masked).not.toContain('hunter2secret');
    expect(r.masked).toContain('localhost:6379/0');
  });

  it('masks a password that contains an unencoded @', () => {
    const r = maskSecretValue('DATABASE_URL', 'postgres://app:p@ss@word@db.local:5432/app');
    expect(r.isSecret).toBe(true);
    expect(r.masked).not.toContain('ss@word');
    expect(r.masked).toBe('postgres://app:••••••••@db.local:5432/app');
  });

  it('leaves credential-free URLs alone', () => {
    expect(maskSecretValue('API_URL', 'http://localhost:8080/v1?x=a@b').isSecret).toBe(false);
  });
});

describe('compose environment mapping syntax', () => {
  it('splits "KEY: value" on the colon even when the value contains =', () => {
    const envVars = parseDockerCompose(
      `services:
  api:
    environment:
      DATABASE_URL: postgres://localhost:5432/app?sslmode=require
  list:
    environment:
      - LIST_STYLE=http://localhost:9000/a:b`,
      'docker-compose.yml',
    ).flatMap((s) => s.envVars);
    expect(envVars.map((e) => e.key)).toEqual(['DATABASE_URL', 'LIST_STYLE']);
    expect(envVars[0].referencedPorts).toEqual([5432]);
    expect(envVars[1].maskedValue).toBe('http://localhost:9000/a:b');
  });
});

describe('local .env discovery', () => {
  const root = mkdtempSync(join(tmpdir(), 'portmap-scan-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('keeps nested file paths relative to the scan root so exports do not merge files', () => {
    mkdirSync(join(root, 'api'));
    mkdirSync(join(root, 'worker'));
    writeFileSync(join(root, 'api', '.env'), 'PORT=8080\n');
    writeFileSync(join(root, 'worker', '.env'), 'PORT=8091\n');
    const files = scanLocalEnvFiles(root).sort((a, b) => a.relativePath.localeCompare(b.relativePath));
    expect(files.map((f) => f.relativePath)).toEqual([join('api', '.env'), join('worker', '.env')]);
    expect(files.map((f) => f.serviceHint)).toEqual(['api', 'worker']);

    const snap = buildTopologySnapshot({ scanDir: root, isDemo: false, sockets: [], containers: [], files });
    const example = exportSanitizedEnvExample(snap.envVars);
    expect(example).toContain(`# --- ${join('api', '.env')} ---`);
    expect(example).toContain(`# --- ${join('worker', '.env')} ---`);
  });
});

describe('--port argument', () => {
  it('accepts only integer TCP ports', () => {
    expect(parsePortArg('5000')).toBe(5000);
    expect(parsePortArg('0')).toBeNull();
    expect(parsePortArg('70000')).toBeNull();
    expect(parsePortArg('80.5')).toBeNull();
    expect(parsePortArg('abc')).toBeNull();
  });
});

describe('generated shell commands', () => {
  it('batch cleanup script runs under bash -n and keeps prose steps as comments', () => {
    const script = buildBatchCleanupScript(DEMO_BLOAT_ITEMS);
    expect(() => execFileSync('bash', ['-n'], { input: script })).not.toThrow();
    for (const line of script.split('\n')) {
      expect(line.startsWith('Use ') || line.startsWith('Append ')).toBe(false);
    }
    expect(script).toContain('# MANUAL: Use multi-stage Dockerfile');
  });

  it('quotes user-typed and parsed paths so shell metacharacters stay literal', () => {
    const cmd = buildNewWorktreeCmd('feat/x', '../wt "$(touch pwned)"');
    expect(cmd).toBe(`git worktree add -b feat/x '../wt "$(touch pwned)"' main`);
    const wt = { ...DEMO_WORKTREES[1], path: "/tmp/it's $HOME" };
    const cmds = buildWorktreeCommands(wt);
    expect(cmds.remove).toContain(`'/tmp/it'\\''s $HOME'`);
    expect(cmds.sync).toBe(`git -C '/tmp/it'\\''s $HOME' fetch origin && git -C '/tmp/it'\\''s $HOME' rebase origin/main`);
  });

  it('never lets a branch name start with a dash (git option injection)', () => {
    expect(buildNewWorktreeCmd('--force', '')).not.toMatch(/-b --/);
  });
});

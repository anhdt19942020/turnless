import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');

let bundleDir = '';
let blockMod;
let tomlMod;
let cordisMod;

before(async () => {
  bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnless-fmt-test-'));
  await esbuild.build({
    entryPoints: [
      path.join(ROOT_DIR, 'src/adapters/managed-block.ts'),
      path.join(ROOT_DIR, 'src/adapters/toml-section.ts'),
      path.join(ROOT_DIR, 'src/adapters/cordis-patch.ts'),
    ],
    outdir: bundleDir,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    outExtension: { '.js': '.mjs' },
    logLevel: 'silent',
  });

  blockMod = await import(pathToFileURL(path.join(bundleDir, 'managed-block.mjs')).href);
  tomlMod = await import(pathToFileURL(path.join(bundleDir, 'toml-section.mjs')).href);
  cordisMod = await import(pathToFileURL(path.join(bundleDir, 'cordis-patch.mjs')).href);
});

after(() => {
  if (bundleDir) {
    fs.rmSync(bundleDir, { recursive: true, force: true });
  }
});

describe('managed-block updater', () => {
  it('inserts, updates idempotently, preserves CRLF/user text, and strips cleanly', () => {
    const fresh = blockMod.upsertManagedBlock('', 'Body v1');
    assert.equal(fresh, '<!-- turnless:start -->\nBody v1\n<!-- turnless:end -->\n');
    assert.equal(blockMod.hasManagedBlock(fresh), true);

    const removedEmpty = blockMod.stripManagedBlock(fresh);
    assert.equal(removedEmpty.removed, true);
    assert.equal(removedEmpty.isEmpty, true);
    assert.equal(removedEmpty.content, '');

    const userCrlf = '# Project Rules\r\n\r\nKeep this section.\r\n';
    const merged = blockMod.upsertManagedBlock(userCrlf, 'Body v1');
    assert.ok(merged.includes('\r\n'));
    assert.equal(merged.includes('Body v1'), true);
    assert.equal(merged.startsWith('# Project Rules\r\n\r\nKeep this section.'), true);

    const updated = blockMod.upsertManagedBlock(merged, 'Body v2');
    assert.equal(updated.includes('Body v1'), false);
    assert.equal(updated.includes('Body v2'), true);

    const stripped = blockMod.stripManagedBlock(updated);
    assert.equal(stripped.removed, true);
    assert.equal(stripped.isEmpty, false);
    assert.equal(stripped.content, '# Project Rules\r\n\r\nKeep this section.\r\n');
  });

  it('fails closed on unpaired, duplicate, or inverted markers including in hasManagedBlock', () => {
    assert.throws(() => blockMod.upsertManagedBlock('<!-- turnless:start -->\nno end', 'x'), /Unpaired/);
    assert.throws(
      () => blockMod.stripManagedBlock('<!-- turnless:end -->\n<!-- turnless:start -->'),
      /Inverted/,
    );
    assert.throws(
      () => blockMod.hasManagedBlock('<!-- turnless:start -->\nno end'),
      /Unpaired/,
    );
    assert.throws(
      () => blockMod.hasManagedBlock('<!-- turnless:start -->\n<!-- turnless:start -->\n<!-- turnless:end -->'),
      /Duplicate/,
    );
  });
});

describe('toml-section updater', () => {
  it('upserts, preserves comments and adjacent tables, escapes Windows paths, and strips cleanly', () => {
    const winPath = 'C:\\Users\\dev\\.turnless\\hosts\\codex\\server.mjs';
    const initial = [
      '# Codex config',
      'model = "gpt-5.2"',
      '',
      '[features]',
      'hooks = true',
      '',
      '[mcp_servers.other]',
      'command = "npx"',
      'args = ["-y", "other-mcp"]',
      '',
    ].join('\r\n');

    const withTurnless = tomlMod.upsertTomlTableSection(
      initial,
      tomlMod.CODEX_SECTION_NAME,
      tomlMod.renderCodexMcpSection(winPath),
    );
    assert.ok(withTurnless.includes('\r\n'));
    assert.equal(tomlMod.hasTomlTableSection(withTurnless), true);
    assert.match(withTurnless, /\[mcp_servers\.other\]/);
    assert.match(withTurnless, /C:\\\\Users\\\\dev/);

    const updated = tomlMod.upsertTomlTableSection(
      withTurnless,
      tomlMod.CODEX_SECTION_NAME,
      tomlMod.renderCodexMcpSection('/opt/turnless/server.mjs'),
    );
    assert.equal((updated.match(/\[mcp_servers\.turnless\]/g) ?? []).length, 1);
    assert.match(updated, /\/opt\/turnless\/server\.mjs/);

    const stripped = tomlMod.stripTomlTableSection(updated);
    assert.equal(stripped.removed, true);
    assert.equal(stripped.isEmpty, false);
    assert.equal(stripped.content, initial);
  });

  it('ignores section-like text inside triple-quoted strings and fails closed on inline conflict', () => {
    const withTripleQuote = [
      'note = """',
      '[mcp_servers.turnless]',
      '"""',
      '',
    ].join('\n');
    assert.equal(tomlMod.hasTomlTableSection(withTripleQuote), false);
    const added = tomlMod.upsertTomlTableSection(
      withTripleQuote,
      tomlMod.CODEX_SECTION_NAME,
      tomlMod.renderCodexMcpSection('/srv.mjs'),
    );
    assert.equal(tomlMod.hasTomlTableSection(added), true);

    assert.throws(
      () => tomlMod.upsertTomlTableSection('mcp_servers = { turnless = {} }\n', tomlMod.CODEX_SECTION_NAME, 'x'),
      /inline or dotted/,
    );
    assert.throws(
      () => tomlMod.upsertTomlTableSection('mcp_servers.turnless.command = "npx"\n', tomlMod.CODEX_SECTION_NAME, 'x'),
      /inline or dotted/,
    );
    assert.throws(
      () => tomlMod.upsertTomlTableSection('[mcp_servers]\nturnless.command = "npx"\n', tomlMod.CODEX_SECTION_NAME, 'x'),
      /inline or dotted/,
    );

    const commentAndArray = [
      '# ignore """ inside comments',
      'items = [',
      '  "[mcp_servers.turnless]",',
      ']',
      '',
    ].join('\n');
    assert.equal(tomlMod.hasTomlTableSection(commentAndArray), false);
    const mergedSafe = tomlMod.upsertTomlTableSection(
      commentAndArray,
      tomlMod.CODEX_SECTION_NAME,
      tomlMod.renderCodexMcpSection('/srv.mjs'),
    );
    assert.equal(tomlMod.hasTomlTableSection(mergedSafe), true);
  });
});

describe('cordis-patch updater', () => {
  it('handles empty templates with [], preserves existing patches, and restores [] on uninstall', () => {
    const dshTemplate = [
      '# Your patch layer for this dsh profile',
      '# a top-level YAML array of loader patch entries',
      '[]',
      '',
    ].join('\n');

    const installed = cordisMod.upsertCordisTurnlessEntry(dshTemplate, 'C:\\Users\\dev\\server.mjs');
    assert.equal(cordisMod.hasCordisTurnlessEntry(installed), true);
    assert.doesNotMatch(installed, /^\[\]$/m);
    assert.match(installed, /name: "@deepseek-ai\/dsh-mcp-client"/);
    assert.match(installed, /--snapshot-instructions/);

    const reinstalled = cordisMod.upsertCordisTurnlessEntry(installed, '/usr/local/server.mjs');
    assert.equal((reinstalled.match(/id: mcp-turnless/g) ?? []).length, 1);
    assert.match(reinstalled, /\/usr\/local\/server\.mjs/);

    const uninstalled = cordisMod.stripCordisTurnlessEntry(reinstalled);
    assert.equal(uninstalled.removed, true);
    assert.equal(uninstalled.isEmpty, false);
    assert.equal(uninstalled.content, dshTemplate);

    const withExisting = [
      '# Keep existing entries',
      '- id: llm-retry',
      '  disabled: false',
      '',
    ].join('\n');
    const merged = cordisMod.upsertCordisTurnlessEntry(withExisting, '/srv.mjs');
    assert.match(merged, /- id: llm-retry/);
    assert.equal(cordisMod.hasCordisTurnlessEntry(merged), true);

    const strippedExisting = cordisMod.stripCordisTurnlessEntry(merged);
    assert.equal(strippedExisting.content, withExisting);
  });

  it('fails closed on non-list YAML mappings, unpaired markers, or unmanaged turnless entries', () => {
    assert.throws(
      () => cordisMod.upsertCordisTurnlessEntry('mcpServers:\n  foo: bar\n', '/srv.mjs'),
      /Expected YAML patch list/,
    );
    assert.throws(
      () => cordisMod.stripCordisTurnlessEntry('# turnless:start\n- insert: []\n'),
      /Unpaired/,
    );
    assert.throws(
      () => cordisMod.upsertCordisTurnlessEntry('[]\n- id: other\n', '/srv.mjs'),
      /after root \[\]/,
    );
    assert.throws(
      () => cordisMod.upsertCordisTurnlessEntry('- insert:\n    - id: mcp-turnless\n', '/srv.mjs'),
      /Unmanaged turnless entry/,
    );
    assert.throws(
      () => cordisMod.upsertCordisTurnlessEntry('- insert:\n    - id: custom\n      config:\n        serverName: turnless\n', '/srv.mjs'),
      /Unmanaged turnless entry/,
    );
  });
});

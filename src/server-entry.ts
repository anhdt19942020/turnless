import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createTurnlessServer } from './mcp/create-server.js';

export {
  CLAUDE_ROUTING_INSTRUCTIONS,
  CLAUDE_ROUTING_INSTRUCTIONS_PREFIX,
  createTurnlessServer,
  type CreateServerOptions,
} from './mcp/create-server.js';

function parseEntryCwd(argv: string[]): string {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--cwd' && typeof argv[i + 1] === 'string' && argv[i + 1]!.trim().length > 0) {
      return argv[i + 1]!;
    }
    if (arg.startsWith('--cwd=') && arg.slice('--cwd='.length).trim().length > 0) {
      return arg.slice('--cwd='.length);
    }
  }
  return process.cwd();
}

function isMainEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const resolvedUrl = pathToFileURL(path.resolve(entry)).href;
  return process.platform === 'win32'
    ? import.meta.url.toLowerCase() === resolvedUrl.toLowerCase()
    : import.meta.url === resolvedUrl;
}

if (isMainEntry() || process.argv.includes('--stdio')) {
  createTurnlessServer(parseEntryCwd(process.argv), {
    snapshotInstructions: process.argv.includes('--snapshot-instructions'),
    multiWorkspace: process.argv.includes('--multi-workspace'),
    claudeMode: process.argv.includes('--claude'),
  }).startStdio();
}

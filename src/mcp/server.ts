import readline from 'node:readline';

export interface ToolTextContent {
  type: 'text';
  text: string;
}

export interface ToolCallResult {
  content: ToolTextContent[];
  isError?: boolean;
}

export interface ToolHandlerContext {
  multiWorkspace?: boolean;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
  handler: (
    args: Record<string, unknown>,
    defaultCwd: string,
    context?: ToolHandlerContext,
  ) => Promise<ToolCallResult>;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export interface TurnlessMcpServerOptions {
  instructionsProvider?: () => string | undefined;
  multiWorkspace?: boolean;
}

const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-03-26', '2024-11-05']);
const DEFAULT_PROTOCOL_VERSION = '2024-11-05';
const SERVER_VERSION = '0.2.1';

function writeResponse(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function writeError(id: string | number | null, code: number, message: string): void {
  writeResponse({
    jsonrpc: '2.0',
    id,
    error: { code, message },
  });
}

/**
 * Zero-dependency MCP JSON-RPC 2.0 stdio server.
 */
export class TurnlessMcpServer {
  private readonly tools = new Map<string, McpToolDefinition>();
  private readonly defaultCwd: string;
  private readonly instructionsProvider?: () => string | undefined;
  private readonly multiWorkspace: boolean;

  constructor(defaultCwd = process.cwd(), opts: TurnlessMcpServerOptions = {}) {
    this.defaultCwd = defaultCwd;
    this.instructionsProvider = opts.instructionsProvider;
    this.multiWorkspace = Boolean(opts.multiWorkspace);
  }

  registerTool(tool: McpToolDefinition): void {
    this.tools.set(tool.name, tool);
  }

  listTools(): Array<Omit<McpToolDefinition, 'handler'>> {
    return [...this.tools.values()].map(({ name, description, inputSchema, annotations, _meta }) => ({
      name,
      description,
      inputSchema,
      ...(annotations ? { annotations } : {}),
      ...(_meta ? { _meta } : {}),
    }));
  }

  async handleMessage(msg: JsonRpcRequest): Promise<void> {
    if (!msg || typeof msg !== 'object' || typeof msg.method !== 'string') {
      if (msg && msg.id !== undefined) {
        writeError(msg.id ?? null, -32600, 'Invalid JSON-RPC request');
      }
      return;
    }

    const hasId = msg.id !== undefined && msg.id !== null;
    const id = msg.id ?? null;

    if (msg.method === 'notifications/initialized' || msg.method === 'notifications/cancelled') {
      return;
    }

    if (msg.method === 'initialize') {
      const requested = typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : '';
      const negotiated = SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : DEFAULT_PROTOCOL_VERSION;
      let instructions: string | undefined;
      if (this.instructionsProvider) {
        try {
          const raw = this.instructionsProvider();
          if (typeof raw === 'string' && raw.trim().length > 0) {
            instructions = raw;
          }
        } catch {
          // Fail-open: never block MCP initialize on optional snapshot instructions.
        }
      }
      writeResponse({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: negotiated,
          capabilities: { tools: {} },
          serverInfo: { name: 'turnless', version: SERVER_VERSION },
          ...(instructions ? { instructions } : {}),
        },
      });
      return;
    }

    if (msg.method === 'ping') {
      if (hasId) {
        writeResponse({ jsonrpc: '2.0', id, result: {} });
      }
      return;
    }

    if (msg.method === 'tools/list') {
      writeResponse({
        jsonrpc: '2.0',
        id,
        result: { tools: this.listTools() },
      });
      return;
    }

    if (msg.method === 'tools/call') {
      const name = typeof msg.params?.name === 'string' ? msg.params.name : '';
      const rawArgs = msg.params?.arguments;
      const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
        ? (rawArgs as Record<string, unknown>)
        : {};

      const tool = this.tools.get(name);
      if (!tool) {
        writeError(id, -32602, `Unknown tool: ${name}`);
        return;
      }

      try {
        const result = await tool.handler(args, this.defaultCwd, { multiWorkspace: this.multiWorkspace });
        writeResponse({
          jsonrpc: '2.0',
          id,
          result,
        });
      } catch (err) {
        writeResponse({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `Tool error: ${(err as Error).message}` }],
            isError: true,
          },
        });
      }
      return;
    }

    if (hasId) {
      writeError(id, -32601, `Method not found: ${msg.method}`);
    }
  }

  startStdio(): void {
    const rl = readline.createInterface({
      input: process.stdin,
      crlfDelay: Infinity,
    });

    const queue: string[] = [];
    let processing = false;

    const drain = async (): Promise<void> => {
      if (processing) return;
      processing = true;
      try {
        while (queue.length > 0) {
          const line = queue.shift()!.trim();
          if (!line) continue;
          let parsed: JsonRpcRequest;
          try {
            parsed = JSON.parse(line) as JsonRpcRequest;
          } catch {
            writeError(null, -32700, 'Parse error');
            continue;
          }
          await this.handleMessage(parsed);
        }
      } finally {
        processing = false;
      }
    };

    rl.on('line', (line) => {
      queue.push(line);
      void drain();
    });

    rl.on('close', () => {
      const waitFinish = (): void => {
        if (processing || queue.length > 0) {
          setTimeout(waitFinish, 10);
          return;
        }
        process.exit(0);
      };
      waitFinish();
    });
  }
}

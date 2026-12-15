/**
 * Stdio MCP server for the SocialCrabs process already listening on port 3847.
 * Hermes starts this with `node dist/mcp.js`. It does not launch a browser itself.
 *
 * Hermes's MCP client writes one JSON-RPC object per line and reads the same
 * way. Do not use Content-Length framing, and do not write anything else to stdout.
 */
import dotenv from 'dotenv';
import readline from 'readline';
import path from 'path';

const root = path.resolve(path.dirname(process.argv[1] || ''), '..');
dotenv.config({ path: path.join(root, '.env'), quiet: true });

const baseUrl = (process.env.SOCIALCRABS_URL || 'http://127.0.0.1:3847').replace(/\/$/, '');
const apiKey = process.env.SOCIALCRABS_API_KEY || process.env.API_KEY || '';

interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  method: 'GET' | 'POST';
  path: string | ((args: Record<string, unknown>) => string);
  body?: (args: Record<string, unknown>) => Record<string, unknown> | undefined;
  timeoutMs?: number;
}

const text = { type: 'string' };
const required = (names: string[]) => names;

function tool(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  requiredNames: string[],
  method: 'GET' | 'POST',
  route: string | ((args: Record<string, unknown>) => string),
  body?: (args: Record<string, unknown>) => Record<string, unknown> | undefined,
  timeoutMs = 180000
): ToolDef {
  return {
    name,
    description,
    inputSchema: { type: 'object', properties, required: required(requiredNames), additionalProperties: false },
    method,
    path: route,
    body,
    timeoutMs,
  };
}

const TOOLS: ToolDef[] = [
  tool('socialcrabs_health', 'Check that the SocialCrabs HTTP server is up.', {}, [], 'GET', '/health', undefined, 15000),
  tool('socialcrabs_status', 'Login state and rate limits for Instagram, Threads, X, and LinkedIn. This opens the saved browser sessions.', {}, [], 'GET', '/api/status', undefined, 90000),
  tool('threads_post', 'Publish a text post on the logged-in Threads account. 500 character limit.', { text, media: { type: 'array', items: text } }, ['text'], 'POST', '/api/threads/post', (a) => ({ text: a.text, media: a.media })),
  tool('threads_reply', 'Reply to a Threads post.', { url: text, text }, ['url', 'text'], 'POST', '/api/threads/reply', (a) => ({ url: a.url, text: a.text })),
  tool('threads_like', 'Like a Threads post.', { url: text }, ['url'], 'POST', '/api/threads/like', (a) => ({ url: a.url })),
  tool('threads_repost', 'Repost a Threads post.', { url: text }, ['url'], 'POST', '/api/threads/repost', (a) => ({ url: a.url })),
  tool('threads_follow', 'Follow a Threads username.', { username: text }, ['username'], 'POST', '/api/threads/follow', (a) => ({ username: a.username })),
  tool('threads_unfollow', 'Unfollow a Threads username.', { username: text }, ['username'], 'POST', '/api/threads/unfollow', (a) => ({ username: a.username })),
  tool('threads_dm', 'Send a Threads direct message when that account accepts messages.', { username: text, message: text }, ['username', 'message'], 'POST', '/api/threads/dm', (a) => ({ username: a.username, message: a.message })),
  tool('threads_profile', 'Read a Threads profile.', { username: text }, ['username'], 'GET', (a) => `/api/threads/profile/${encodeURIComponent(String(a.username))}`, undefined, 60000),
  tool('threads_search', 'Search public Threads posts.', { query: text, limit: { type: 'integer' } }, ['query'], 'GET', (a) => `/api/threads/search?q=${encodeURIComponent(String(a.query))}&n=${encodeURIComponent(String(a.limit || 10))}`, undefined, 90000),
  tool('instagram_like', 'Like an Instagram post.', { url: text }, ['url'], 'POST', '/api/instagram/like', (a) => ({ url: a.url })),
  tool('instagram_comment', 'Comment on an Instagram post.', { url: text, text }, ['url', 'text'], 'POST', '/api/instagram/comment', (a) => ({ url: a.url, text: a.text })),
  tool('instagram_follow', 'Follow an Instagram username.', { username: text }, ['username'], 'POST', '/api/instagram/follow', (a) => ({ username: a.username })),
  tool('instagram_unfollow', 'Unfollow an Instagram username.', { username: text }, ['username'], 'POST', '/api/instagram/unfollow', (a) => ({ username: a.username })),
  tool('instagram_dm', 'Send an Instagram direct message.', { username: text, message: text }, ['username', 'message'], 'POST', '/api/instagram/dm', (a) => ({ username: a.username, message: a.message })),
  tool('instagram_profile', 'Read an Instagram profile.', { username: text }, ['username'], 'GET', (a) => `/api/instagram/profile/${encodeURIComponent(String(a.username))}`, undefined, 60000),
];

const byName = new Map(TOOLS.map((item) => [item.name, item]));

function send(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function result(id: unknown, value: unknown): void {
  send({ jsonrpc: '2.0', id, result: value });
}

function error(id: unknown, code: number, message: string): void {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

async function callTool(name: string, args: Record<string, unknown>): Promise<string> {
  const spec = byName.get(name);
  if (!spec) throw new Error(`Unknown tool: ${name}`);
  const route = typeof spec.path === 'function' ? spec.path(args) : spec.path;
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (apiKey && route !== '/health') headers['x-api-key'] = apiKey;
  const response = await fetch(`${baseUrl}${route}`, {
    method: spec.method,
    headers,
    body: spec.method === 'POST' ? JSON.stringify(spec.body ? spec.body(args) : args) : undefined,
    signal: AbortSignal.timeout(spec.timeoutMs || 180000),
  });
  const textBody = await response.text();
  if (!response.ok) {
    throw new Error(`SocialCrabs ${response.status}: ${textBody.slice(0, 500)}`);
  }
  return textBody;
}

async function handle(message: { id?: unknown; method?: string; params?: Record<string, unknown> }): Promise<void> {
  const { id, method, params } = message;
  if (!method) return;
  if (method === 'notifications/initialized' || method.startsWith('notifications/')) return;
  if (id === undefined) return;

  if (method === 'initialize') {
    const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2024-11-05';
    result(id, {
      protocolVersion: requested,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'socialcrabs', version: '0.0.49' },
    });
    return;
  }
  if (method === 'ping') {
    result(id, {});
    return;
  }
  if (method === 'tools/list') {
    result(id, {
      tools: TOOLS.map((item) => ({
        name: item.name,
        description: item.description,
        inputSchema: item.inputSchema,
      })),
    });
    return;
  }
  if (method === 'tools/call') {
    const name = String(params?.name || '');
    const args = (params?.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<string, unknown>;
    try {
      const textBody = await callTool(name, args);
      result(id, { content: [{ type: 'text', text: textBody }], isError: false });
    } catch (err) {
      result(id, { content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }], isError: true });
    }
    return;
  }
  error(id, -32601, `Method not found: ${method}`);
}

const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

lines.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const message = JSON.parse(trimmed) as { id?: unknown; method?: string; params?: Record<string, unknown> };
    void handle(message);
  } catch (err) {
    process.stderr.write(`socialcrabs-mcp: ${err instanceof Error ? err.message : String(err)}\n`);
  }
});

lines.on('close', () => process.exit(0));

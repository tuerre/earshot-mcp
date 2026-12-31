#!/usr/bin/env node
import { createRequire } from 'node:module';
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { type GeminiClient, createClient } from './gemini.js';
import { JobStore } from './jobs.js';
import { registerTools } from './tools.js';

const { version } = createRequire(import.meta.url)('../package.json') as { version: string };

// Stay well under the ~60 s tool timeout some MCP clients enforce.
const waitSeconds = Number(process.env.EARSHOT_WAIT_SECONDS) || 45;
const jobs = new JobStore({ waitMs: waitSeconds * 1000, ttlMs: 60 * 60_000 });

let client: GeminiClient | undefined;
const getClient = () => (client ??= createClient(process.env.GEMINI_API_KEY));

const handle = serveStdio(
  () => {
    const server = new McpServer({ name: 'earshot-mcp', version });
    registerTools(server, { jobs, getClient });
    return server;
  },
  { onerror: (error) => console.error(`earshot: ${error.message}`) },
);

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  await jobs.shutdown(5000); // lets running jobs delete their uploads
  await handle.close();
  process.exit(0);
}
process.stdin.on('end', shutdown);
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

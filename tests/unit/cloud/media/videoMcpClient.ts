import { build } from 'esbuild';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, expect, vi } from 'vitest';

let bundle: string | undefined;
const clients = new Set<Client>();
afterEach(async () => {
  await Promise.all([...clients].map((client) => client.close()));
  clients.clear();
});
afterAll(() => {
  if (bundle) fs.rmSync(path.dirname(bundle), { recursive: true, force: true });
});

/** Each connection is a fresh built-in MCP process. Only the desktop service survives a disconnect. */
export async function videoMcpClient(mode: 'ordinary' | 'account' | 'recovery') {
  if (!bundle) {
    bundle = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'video-mcp-')), 'server.cjs');
    await build({
      entryPoints: ['packages/desktop/src/process/resources/builtinMcp/videoMediaServer.ts'],
      outfile: bundle,
      platform: 'node',
      format: 'cjs',
      bundle: true,
      external: ['electron', 'sharp'],
      loader: { '.wasm': 'empty' },
    });
  }
  const env: Record<string, string> = {
    NODE_PATH: path.resolve('node_modules'),
    OPENH3_MEDIA_ACCOUNT_ONLY: mode === 'ordinary' ? '0' : '1',
    OPENH3_MEDIA_RECOVERY_ONLY: mode === 'recovery' ? '1' : '0',
  };
  for (const key of ['DESKTOP_MEDIA_CONTEXT', 'CONVERSATION_ID', 'RUNTIME_TOKEN', 'USER_ID', 'MEDIA_WORKSPACE']) {
    const name = 'OPENH3_' + key;
    env[name] = process.env[name]!;
  }
  const transport = new StdioClientTransport({ command: process.execPath, args: [bundle], env });
  const client = new Client({ name: 'video-recovery-test', version: '1' });
  clients.add(client);
  await client.connect(transport);
  const describeGenerate = async () =>
    (await client.listTools()).tools.find(({ name }) => name === 'openh3_cloud_video_generate')?.description;
  // Let the initial catalog refresh finish before pausing a specific desktop handshake.
  if (mode !== 'recovery') {
    await vi.waitFor(async () => expect(await describeGenerate()).toContain('Current selected model catalog'), {
      timeout: 5000,
    });
  }
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    const content = result.content as Array<{ text: string }>;
    return { content, isError: result.isError };
  };
  return {
    pid: transport.pid,
    close: async () => {
      await client.close();
      clients.delete(client);
    },
    describeGenerate,
    generate: (submissionId: string) =>
      call('openh3_cloud_video_generate', { submissionId, input: { prompt: 'original' } }),
    recover: (submissionId: string) => call('openh3_cloud_video_recover', { submissionId }),
  };
}

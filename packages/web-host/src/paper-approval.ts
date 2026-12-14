import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Writable } from 'node:stream';

export type PaperApproval = {
  plot: boolean;
  text: string;
  texts: number;
  image: string | null;
  images: number;
  bytes: number;
  price: { unit: string; usd: number; from?: boolean } | null;
};

const prefix = 'OPENH3_PAPERBANANA_V1 ';

// Only the parent receives this dedicated child stream. Never route prompts or
// decisions through generic renderer IPC, the conversation API, or the agent.
export function bindPaperApproval(
  input: Writable,
  capability: string,
  confirm: (request: PaperApproval) => Promise<boolean>
) {
  let pending = '';
  let busy = false;
  input.on('error', () => input.destroy());

  async function handle(line: string) {
    if (busy || !input.writable) return;
    const parts = line.slice(prefix.length).trim().split(' ');
    if (parts.length !== 2) return;
    const [encoded, signature] = parts;
    const expected = createHmac('sha256', capability)
      .update(prefix + encoded)
      .digest();
    const proof = Buffer.from(signature, 'base64');
    if (proof.length !== expected.length || !timingSafeEqual(proof, expected)) return;
    const { id, ...request } = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) return;
    busy = true;
    try {
      const accepted = await confirm(request).catch(() => false);
      if (input.writable) input.write(id + (accepted ? ' approve\n' : ' cancel\n'));
    } finally {
      busy = false;
    }
  }

  // stdout can split a notice anywhere. Keep only the small control frame
  // between chunks and pass unrelated startup events through immediately.
  return (chunk: Buffer): Buffer => {
    const data = pending + chunk.toString();
    pending = '';
    const output: string[] = [];
    for (const line of data.split(/(?<=\n)/)) {
      if (!line.endsWith('\n') && (prefix.startsWith(line) || line.startsWith(prefix))) {
        if (line.length < 8192) pending = line;
      } else if (line.startsWith(prefix)) {
        if (line.length < 8192) void handle(line).catch(() => {});
      } else {
        output.push(line);
      }
    }
    return Buffer.from(output.join(''));
  };
}

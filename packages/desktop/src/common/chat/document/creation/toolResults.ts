import type { TMessage } from '@/common/chat/chatLib';

/** Read JSON tool payloads from both native and ACP tool transports. */
export function toolResultRecords(message: { type: string; content: unknown }): Record<string, unknown>[] {
  if (!['tool_call', 'acp_tool_call', 'tool_group'].includes(message.type)) return [];
  const records: Record<string, unknown>[] = [];
  let remaining = 1000;
  const visit = (value: unknown, depth = 0): void => {
    if (depth > 10 || --remaining < 0) return;
    if (typeof value === 'string') {
      if (value.length > 1_000_000) return;
      try {
        visit(JSON.parse(value), depth + 1);
      } catch {
        /* Incomplete and plain-text outputs have no payload. */
      }
    } else if (Array.isArray(value)) value.forEach((item) => visit(item, depth + 1));
    else if (value && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      records.push(record);
      for (const [key, child] of Object.entries(record))
        if (!['args', 'input', 'raw_input', 'rawInput'].includes(key)) visit(child, depth + 1);
    }
  };
  visit(message.content);
  return records;
}

export function creationOperationIds(messages: Array<{ type: string; content: unknown }>): string[] {
  return [
    ...new Set(
      messages
        .flatMap(toolResultRecords)
        .map((record) => record.creationOperationId)
        .filter(
          (id): id is string =>
            typeof id === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id)
        )
    ),
  ];
}

/** Keep the reference in text as well: ACP transports may discard structuredContent. */
export function generatedImageToolResult(path: string, text = `Generated image saved to: ${path}`) {
  const structuredContent = { generatedImage: { schemaVersion: 1, path } };
  return {
    content: [
      { type: 'text' as const, text },
      { type: 'text' as const, text: JSON.stringify(structuredContent) },
    ],
    structuredContent,
  };
}

const imagePath = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length <= 32768 &&
  /^(?:[A-Za-z]:[/\\]|\/|\\\\)/.test(value) &&
  !value.includes(String.fromCharCode(0)) &&
  !/[\r\n]/.test(value) &&
  !value.split(/[/\\]/).includes('..') &&
  /\.(?:png|jpe?g|webp|gif)$/i.test(value);

/** Read only successful tool outputs, never prompts, tool inputs, or assistant prose.
 * Paths remain untrusted: the renderer must load them through the filesystem sandbox.
 */
export function generatedImagePaths(messages: Array<{ type: string; content: unknown }>): string[] {
  const paths = new Set<string>();
  const read = (output: unknown) => {
    let saved: string | undefined;
    let legacy: string | undefined;
    let failed = false;
    let remaining = 1000;
    const visit = (value: unknown, depth = 0, fragment = false): void => {
      if (depth > 10 || --remaining < 0) return;
      if (typeof value === 'string') {
        if (value.length > 1_000_000) return;
        try {
          visit(JSON.parse(value), depth + 1, fragment);
          return;
        } catch {
          /* Plain or flattened text. */
        }
        for (const match of value.matchAll(/^Generated image saved to: ([^\r\n]+)$/gim))
          if (imagePath(match[1])) legacy = match[1];
        // Native MCP joins text blocks. Only parse result envelopes at line roots;
        // never search arbitrary job fields such as a user-authored spec.prompt.
        for (const line of value.split(/\r?\n/).slice(-1000)) {
          if (!line.startsWith('{')) continue;
          try {
            visit(JSON.parse(line), depth + 1, true);
          } catch {
            /* Ordinary provider prose. */
          }
        }
      } else if (Array.isArray(value)) value.forEach((item) => visit(item, depth + 1, fragment));
      else if (value && typeof value === 'object') {
        const record = value as Record<string, unknown>;
        if (record.isError === true || record.is_error === true) {
          if (!fragment) failed = true;
          return;
        }
        const image = record.generatedImage as Record<string, unknown> | undefined;
        if (image?.schemaVersion === 1 && imagePath(image.path)) saved = image.path;
        // These are transport wrappers, not arbitrary business payload fields.
        for (const key of ['content', 'text', 'result', 'structuredContent', 'structured_content'])
          if (key in record) visit(record[key], depth + 1, fragment);
      }
    };
    visit(output);
    if (!failed && (saved || legacy)) paths.add((saved || legacy)!);
  };
  for (const message of messages) {
    const content = message.content as Record<string, unknown> | null;
    if (message.type === 'tool_call' && content?.status === 'completed') read(content.output);
    if (message.type === 'tool_group' && Array.isArray(message.content))
      for (const item of message.content) if (item?.status === 'Success') read(item.result_display);
    if (message.type === 'acp_tool_call') {
      const update = content?.update as Record<string, unknown> | undefined;
      if (update?.status === 'completed') {
        read(update.rawOutput);
        read(update.raw_output);
        read(update.content);
      }
    }
  }
  return [...paths];
}

/** Resolve same-name file links in the same assistant turn; display never relies on these links. */
export function generatedImagePathsByMessage(messages: TMessage[]): Map<string, ReadonlyMap<string, string>> {
  const replies = new Map<string, ReadonlyMap<string, string>>();
  let imagePaths = new Map<string, string>();
  for (const message of messages) {
    if (message.position === 'right') imagePaths = new Map();
    if (message.hidden) continue;
    if (message.type === 'text' && message.position === 'left' && imagePaths.size) {
      replies.set(message.id, imagePaths);
    }
    for (const path of generatedImagePaths([message])) imagePaths.set(path.split(/[/\\]/).pop()!.toLowerCase(), path);
  }
  return replies;
}

/** Extract submitted H3 jobs from MCP/native/ACP results, never from tool arguments. */
export function h3ToolJobIds(messages: Array<{ type: string; content: unknown }>): string[] {
  const ids = new Set<string>();
  for (const message of messages) {
    const native = message.type === 'tool_call';
    const content = message.content as { name?: unknown; output?: unknown } | null;
    if (
      native &&
      (typeof content?.name !== 'string' ||
        !['openh3_h3_generate_video', 'openh3_h3_job_status'].includes(content.name.replace(/^aionui_/, 'openh3_')))
    )
      continue;
    const outputs = toolResultRecords(native ? { type: 'tool_call', content: content?.output } : message);
    for (const output of outputs) {
      if (
        typeof output.id === 'string' &&
        /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(output.id) &&
        (native ||
          (output.spec &&
            ['queued', 'running', 'succeeded', 'failed', 'cancelled'].includes(String(output.status)) &&
            Array.isArray(output.artifacts)))
      )
        ids.add(output.id);
    }
  }
  return [...ids];
}

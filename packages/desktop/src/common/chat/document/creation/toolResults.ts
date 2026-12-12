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
  const content = [
    { type: 'text' as const, text },
    { type: 'text' as const, text: JSON.stringify(structuredContent) },
  ];
  // Preserve the short result contract; compact native history retains only the beginning of long text.
  if (JSON.stringify({ content, structuredContent }).length > 4096)
    content.unshift({
      type: 'text',
      text: JSON.stringify({ generatedImageReference: structuredContent.generatedImage }),
    });
  return {
    content,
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
  const isImageTool = (name: unknown) =>
    typeof name === 'string' && /^(?:mcp__[^\s]+_)?(?:openh3|aionui)_image_generation$/.test(name);
  // A generic MCP call carries its selector at args.tool. Never infer identity
  // from the tool's argument body, output, or a command that prints an MCP log.
  const isImageCall = (name: unknown, args?: unknown) =>
    isImageTool(name) ||
    (name === 'mcpToolCall' &&
      !!args &&
      typeof args === 'object' &&
      isImageTool((args as Record<string, unknown>).tool));
  const read = (output: unknown, allowLegacy = false) => {
    let saved: string | undefined;
    let reference: string | undefined;
    let completeReference: string | undefined;
    let legacy: string | undefined;
    let failed = false;
    let remaining = 1000;
    const visit = (value: unknown, depth = 0, fragment = false, terminal = false): void => {
      if (depth > 10 || --remaining < 0) return;
      if (typeof value === 'string') {
        if (value.length > 1_000_000) return;
        try {
          visit(JSON.parse(value), depth + 1, fragment, terminal);
          return;
        } catch {
          /* Plain or flattened text. */
        }
        if (allowLegacy)
          for (const match of value.matchAll(/^Generated image saved to: ([^\r\n]+)$/gim))
            if (imagePath(match[1])) legacy = match[1];
        // Native MCP joins text blocks. Only parse result envelopes at line roots;
        // never search arbitrary job fields such as a user-authored spec.prompt.
        const lines = value.trimEnd().split(/\r?\n/);
        // Codex appends pretty structuredContent after the text blocks. Its
        // terminal JSON envelope takes precedence over metadata in provider prose.
        const trailingRoot = value.trimEnd().slice(value.lastIndexOf('\n{') + 1);
        if (trailingRoot.startsWith('{')) {
          try {
            visit(JSON.parse(trailingRoot), depth + 1, true, terminal);
          } catch {
            /* Compact history may end partway through an envelope. */
          }
        }
        // A compact preview can contain thousands of short lines; always inspect its durable prefix.
        const candidates = lines.length > 1000 ? [lines[0], ...lines.slice(-1000)] : lines;
        const inspect = (line: string, last: boolean) => {
          if (!line.startsWith('{')) return;
          try {
            visit(JSON.parse(line), depth + 1, true, terminal && last);
          } catch {
            /* Ordinary provider prose. */
          }
        };
        // The helper appends its canonical metadata. Read it before provider prose can spend the traversal budget.
        inspect(candidates[candidates.length - 1], true);
        candidates.slice(0, -1).forEach((line) => inspect(line, false));
      } else if (Array.isArray(value)) {
        if (value.length) visit(value[value.length - 1], depth + 1, fragment, terminal);
        value.slice(0, -1).forEach((item) => visit(item, depth + 1, fragment));
      } else if (value && typeof value === 'object') {
        const record = value as Record<string, unknown>;
        if (record.isError === true || record.is_error === true) {
          if (!fragment) failed = true;
          return;
        }
        const image = record.generatedImage as Record<string, unknown> | undefined;
        if (image?.schemaVersion === 1 && imagePath(image.path)) {
          saved = image.path;
          if (terminal) completeReference = image.path;
        }
        const short = record.generatedImageReference as Record<string, unknown> | undefined;
        if (!reference && short?.schemaVersion === 1 && imagePath(short.path)) reference = short.path;
        // These are transport wrappers, not arbitrary business payload fields.
        for (const key of ['content', 'text', 'result', 'structuredContent', 'structured_content'])
          if (key in record) visit(record[key], depth + 1, fragment, terminal);
      }
    };
    visit(output, 0, false, true);
    const path = completeReference || reference || saved || legacy;
    if (!failed && path) paths.add(path);
  };
  for (const message of messages) {
    const content = message.content as Record<string, unknown> | null;
    if (message.type === 'tool_call' && content?.status === 'completed' && isImageCall(content.name, content.args))
      read(content.output, true);
    if (message.type === 'tool_group' && Array.isArray(message.content))
      for (const item of message.content)
        if (
          item?.status === 'Success' &&
          (isImageCall(item.name, item.args) ||
            (item.name === 'mcpToolCall' &&
              item.confirmationDetails?.type === 'mcp' &&
              isImageTool(item.confirmationDetails.tool_name)))
        )
          read(item.result_display, true);
    if (message.type === 'acp_tool_call') {
      const update = content?.update as Record<string, unknown> | undefined;
      if (update?.status === 'completed' && isImageCall(update.title, update.rawInput ?? update.raw_input)) {
        read(update.rawOutput, true);
        read(update.raw_output, true);
        read(update.content, true);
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

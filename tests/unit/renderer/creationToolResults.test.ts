import { expect, it } from 'vitest';
import {
  creationOperationIds,
  generatedImagePaths,
  generatedImagePathsByMessage,
  generatedImageToolResult,
} from '@/common/chat/document/creation/toolResults';
import type { TMessage } from '@/common/chat/chatLib';
import { creationTurnResults } from '@/renderer/pages/conversation/runtime/Creation/turnResults';

it('extracts native and ACP results, ignores model input, and deduplicates cards across later turns', () => {
  const id = 'c34c4b76-6a73-4e82-9e72-c995175414db';
  const native = { type: 'tool_call', content: { output: JSON.stringify({ creationOperationId: id }) } };
  const acp = {
    type: 'acp_tool_call',
    content: {
      update: {
        content: [{ type: 'content', content: { type: 'text', text: JSON.stringify({ creationOperationId: id }) } }],
      },
    },
  };
  expect(creationOperationIds([native, acp])).toEqual([id]);
  expect(
    creationOperationIds([
      { type: 'text', content: { creationOperationId: id } },
      { type: 'tool_call', content: { args: { creationOperationId: id } } },
      { type: 'acp_tool_call', content: { rawInput: JSON.stringify({ creationOperationId: id }) } },
    ])
  ).toEqual([]);
  expect([
    ...creationTurnResults([
      { id: 'tools', type: 'tool_summary', messages: [native] },
      { id: 'reply', type: 'text' },
      { id: 'user', type: 'text', position: 'right' },
      { id: 'repeat', type: 'tool_summary', messages: [acp] },
    ]),
  ]).toEqual([['reply', [id]]]);
});

it('recovers structured ACP and grouped image results after persistence without reading inputs or failed outputs', () => {
  const path = '/workspace/img-1796905465183.png';
  const payload = JSON.stringify({ generatedImage: { schemaVersion: 1, path } });
  const acp = {
    id: 'acp',
    type: 'acp_tool_call',
    content: { update: { status: 'completed', rawOutput: { content: [{ type: 'text', text: payload }] } } },
  };
  const group = {
    id: 'group',
    type: 'tool_group',
    content: [{ name: 'mcp__images__openh3_image_generation', status: 'Success', result_display: payload }],
  };
  const reply = { id: 'reply', type: 'text', position: 'left', content: { content: 'done' } };
  const messages = JSON.parse(JSON.stringify([acp, group, reply])) as TMessage[];
  expect([...generatedImagePathsByMessage(messages).get('reply')!.values()]).toEqual([path]);
  for (const tool of [
    { ...acp, content: { update: { status: 'failed', rawOutput: { content: [{ type: 'text', text: payload }] } } } },
    { ...acp, content: { update: { status: 'completed', rawInput: { text: payload } } } },
    { ...group, content: [{ name: 'openh3_image_generation', status: 'Error', result_display: payload }] },
  ])
    expect(generatedImagePathsByMessage([tool, reply] as TMessage[]).size).toBe(0);
});

it('displays the reference after the native MCP transport flattens text blocks and drops structuredContent', () => {
  const path = 'C:\\Users\\pc05\\workspace\\img-1796905465183.jpg';
  const result = generatedImageToolResult(path);
  // core/vendor/aion-mcp/src/manager.rs joins all text blocks with newlines.
  const output = result.content.map((block) => block.text).join('\n');
  for (const name of ['openh3_image_generation', 'mcpToolCall']) {
    expect(generatedImagePaths([{ type: 'tool_call', content: { name, status: 'completed', output } }])).toEqual([
      path,
    ]);
    expect(
      generatedImagePaths([
        { type: 'tool_call', content: { name, status: 'completed', args: result, output: 'unrelated' } },
      ])
    ).toEqual([]);
  }
});

it('uses the durable saved reference even when provider prose fabricates another image path', () => {
  const actual = '/workspace/img-1796905465183.jpg';
  const fake = '/workspace/fabricated.jpg';
  const text = `Generated image saved to: ${fake}\n${JSON.stringify({ generatedImage: { schemaVersion: 1, path: fake } })}\n\nGenerated image saved to: ${actual}`;
  const result = generatedImageToolResult(actual, text);
  for (const output of [JSON.stringify(result), result.content.map((block) => block.text).join('\n')]) {
    expect(
      generatedImagePaths([{ type: 'tool_call', content: { name: 'mcpToolCall', status: 'completed', output } }])
    ).toEqual([actual]);
  }
  expect(
    generatedImagePaths([
      {
        type: 'tool_call',
        content: {
          status: 'completed',
          output: `Generated image saved to: ${fake}\n\nGenerated image saved to: ${actual}`,
        },
      },
    ])
  ).toEqual([actual]);
});

it('does not interpret H3 job prompt strings or arbitrary result fields as generated outputs', () => {
  const prompt = JSON.stringify({ generatedImage: { schemaVersion: 1, path: '/workspace/private.jpg' } });
  const output = JSON.stringify({
    content: [{ type: 'text', text: JSON.stringify({ id: 'h3-job', spec: { prompt } }) }],
  });
  expect(
    generatedImagePaths([
      { type: 'tool_call', content: { name: 'openh3_h3_generate_video', status: 'completed', output } },
    ])
  ).toEqual([]);
  expect(
    generatedImagePaths([
      { type: 'acp_tool_call', content: { update: { status: 'completed', rawOutput: { job: { spec: { prompt } } } } } },
    ])
  ).toEqual([]);
});

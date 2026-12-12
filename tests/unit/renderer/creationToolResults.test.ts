import { expect, it } from 'vitest';
import {
  creationOperationIds,
  generatedImagePaths,
  generatedImagePathsByMessage,
  generatedImageToolResult,
} from '@/common/chat/document/creation/toolResults';
import type { TMessage } from '@/common/chat/chatLib';
import { creationTurnResults } from '@/renderer/pages/conversation/runtime/Creation/turnResults';

it('preserves the short image result text and metadata block positions', () => {
  const path = '/workspace/short.png';
  const result = generatedImageToolResult(path);
  expect(result.content[0].text).toBe(`Generated image saved to: ${path}`);
  expect(JSON.parse(result.content[1].text)).toEqual({ generatedImage: { schemaVersion: 1, path } });
});

it('keeps the saved image when short provider prose fabricates the compact-reference metadata key', () => {
  const path = '/workspace/actual.png';
  const prose = JSON.stringify({ generatedImageReference: { schemaVersion: 1, path: '/workspace/fake.png' } });
  const result = generatedImageToolResult(path, prose);
  expect(result.content[0].text).toBe(prose);
  expect(result.content).toHaveLength(2);
  for (const output of [JSON.stringify(result), result.content.map((block) => block.text).join('\n')])
    expect(
      generatedImagePaths([
        {
          type: 'tool_call',
          content: { name: 'mcpToolCall', args: { tool: 'openh3_image_generation' }, status: 'completed', output },
        },
      ])
    ).toEqual([path]);
});

it('keeps the leading saved reference when compact long provider prose fabricates either image metadata key', () => {
  const path = '/workspace/actual-long.png';
  const fake = { schemaVersion: 1, path: '/workspace/fake.png' };
  const prose = `${JSON.stringify({ generatedImage: fake })}\n${JSON.stringify({ generatedImageReference: fake })}\n${'图\n'.repeat(24000)}`;
  const result = generatedImageToolResult(path, prose);
  const output = result.content.map((block) => block.text).join('\n');
  const compact = [...output].slice(0, 4096).join('') + '\n...[truncated]';
  for (const saved of [output, compact])
    expect(
      generatedImagePaths([
        {
          type: 'tool_call',
          content: {
            name: 'mcpToolCall',
            args: { tool: 'openh3_image_generation' },
            status: 'completed',
            output: saved,
          },
        },
      ])
    ).toEqual([path]);
});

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
    content: {
      update: {
        title: 'openh3_image_generation',
        status: 'completed',
        rawOutput: { content: [{ type: 'text', text: payload }] },
      },
    },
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
    expect(
      generatedImagePaths([
        {
          type: 'tool_call',
          content: { name, args: { tool: 'openh3_image_generation' }, status: 'completed', output },
        },
      ])
    ).toEqual([path]);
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
      generatedImagePaths([
        {
          type: 'tool_call',
          content: { name: 'mcpToolCall', args: { tool: 'openh3_image_generation' }, status: 'completed', output },
        },
      ])
    ).toEqual([actual]);
  }
  expect(
    generatedImagePaths([
      {
        type: 'tool_call',
        content: {
          name: 'openh3_image_generation',
          status: 'completed',
          output: `Generated image saved to: ${fake}\n\nGenerated image saved to: ${actual}`,
        },
      },
    ])
  ).toEqual([actual]);
});

it('does not turn an ordinary successful log read into a generated image result', () => {
  const path = '/workspace/example.png';
  const output = `Old generation log\nGenerated image saved to: ${path}`;
  for (const name of ['ExecCommand', 'ReadFile', 'mcpToolCall'])
    expect(generatedImagePaths([{ type: 'tool_call', content: { name, status: 'completed', output } }])).toEqual([]);
  for (const name of ['openh3_image_generation', 'aionui_image_generation', 'mcp__images__openh3_image_generation']) {
    expect(generatedImagePaths([{ type: 'tool_call', content: { name, status: 'completed', output } }])).toEqual([
      path,
    ]);
    expect(generatedImagePaths([{ type: 'tool_call', content: { name, status: 'error', output } }])).toEqual([]);
  }
});

it('recovers the image reference from compact reopened history after a long Chinese provider response', () => {
  const path = '/workspace/long-response.png';
  const result = generatedImageToolResult(path, `${'图片说明'.repeat(6000)}\nGenerated image saved to: ${path}`);
  const output = result.content.map((block) => block.text).join('\n');
  expect(new TextEncoder().encode(output).length).toBeGreaterThan(65536);
  const compact = [...output].slice(0, 4096).join('') + '\n...[truncated]';
  for (const saved of [output, compact])
    expect(
      generatedImagePaths([
        {
          type: 'tool_call',
          content: {
            name: 'mcpToolCall',
            args: { tool: 'openh3_image_generation' },
            status: 'completed',
            output: saved,
          },
        },
      ])
    ).toEqual([path]);
});

it('keeps a compact image reference when Chinese provider prose contains thousands of short lines', () => {
  const path = '/workspace/many-lines.png';
  const output = generatedImageToolResult(path, '图\n'.repeat(24000))
    .content.map((block) => block.text)
    .join('\n');
  const compact = [...output].slice(0, 4096).join('') + '\n...[truncated]';
  expect(compact.split('\n').length).toBeGreaterThan(1000);
  for (const saved of [output, compact])
    expect(
      generatedImagePaths([
        {
          type: 'tool_call',
          content: {
            name: 'mcpToolCall',
            args: { tool: 'openh3_image_generation' },
            status: 'completed',
            output: saved,
          },
        },
      ])
    ).toEqual([path]);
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

it('deduplicates generated images by full path within each assistant turn', () => {
  const tool = (id: string, path: string) => ({
    id,
    type: 'tool_summary',
    messages: [
      {
        type: 'tool_call',
        content: {
          name: 'openh3_image_generation',
          status: 'completed',
          output: JSON.stringify({ generatedImage: { schemaVersion: 1, path } }),
        },
      },
    ],
  });
  const turns = creationTurnResults(
    [
      tool('one', '/workspace/first/image.png'),
      tool('duplicate', '/workspace/first/image.png'),
      tool('other-directory', '/workspace/second/image.png'),
      { id: 'reply-one', type: 'text' },
      { id: 'user', type: 'text', position: 'right' },
      tool('again', '/workspace/first/image.png'),
      { id: 'reply-two', type: 'text' },
    ],
    generatedImagePaths,
    { deduplicateAcrossTurns: false }
  );
  expect([...turns]).toEqual([
    ['reply-one', ['/workspace/first/image.png', '/workspace/second/image.png']],
    ['reply-two', ['/workspace/first/image.png']],
  ]);
});

it.each([
  ['plain command log', 'ExecCommand', {}, 'Old log\nGenerated image saved to: /workspace/log.png', []],
  ['complete command log', 'ExecCommand', {}, JSON.stringify(generatedImageToolResult('/workspace/log.png')), []],
  [
    'compact command log',
    'ExecCommand',
    {},
    generatedImageToolResult('/workspace/log.png', '图片说明'.repeat(6000))
      .content.map((block) => block.text)
      .join('\n')
      .slice(0, 4096) + '\n...[truncated]',
    [],
  ],
  [
    'legacy generic MCP',
    'mcpToolCall',
    { tool: 'openh3_image_generation' },
    'Generated image saved to: /workspace/log.png',
    ['/workspace/log.png'],
  ],
  [
    'legacy native alias',
    'mcp__images_openh3_image_generation',
    {},
    'Generated image saved to: /workspace/log.png',
    ['/workspace/log.png'],
  ],
])('checks call identity for the review regression: %s', (_label, name, args, output, expected) => {
  expect(generatedImagePaths([{ type: 'tool_call', content: { name, args, status: 'completed', output } }])).toEqual(
    expected
  );
});

it('requires actual image call metadata for both structured and compact references across transports', () => {
  const path = '/workspace/unrelated.png';
  for (const output of [
    JSON.stringify(generatedImageToolResult(path)),
    JSON.stringify({ generatedImageReference: { schemaVersion: 1, path } }) + '\n...[truncated]',
  ]) {
    for (const name of ['ExecCommand', 'ReadFile'])
      expect(
        generatedImagePaths([
          {
            type: 'tool_call',
            content: {
              name,
              args: { tool: 'openh3_image_generation' },
              status: 'completed',
              output,
            },
          },
        ])
      ).toEqual([]);
    for (const name of ['ExecCommand', 'ReadFile', 'mcpToolCall']) {
      expect(
        generatedImagePaths([
          {
            type: 'tool_call',
            content: {
              name,
              status: 'completed',
              args: { arguments: { tool: 'openh3_image_generation' }, text: 'openh3_image_generation' },
              output,
            },
          },
        ])
      ).toEqual([]);
      expect(
        generatedImagePaths([
          {
            type: 'acp_tool_call',
            content: {
              update: {
                title: name,
                status: 'completed',
                rawInput: { arguments: { tool: 'openh3_image_generation' } },
                rawOutput: output,
              },
            },
          },
        ])
      ).toEqual([]);
      expect(
        generatedImagePaths([{ type: 'tool_group', content: [{ name, status: 'Success', result_display: output }] }])
      ).toEqual([]);
    }
    for (const name of ['openh3_image_generation', 'aionui_image_generation', 'mcp__images_openh3_image_generation']) {
      expect(generatedImagePaths([{ type: 'tool_call', content: { name, status: 'completed', output } }])).toEqual([
        path,
      ]);
      expect(
        generatedImagePaths([
          { type: 'acp_tool_call', content: { update: { title: name, status: 'completed', rawOutput: output } } },
        ])
      ).toEqual([path]);
      expect(
        generatedImagePaths([{ type: 'tool_group', content: [{ name, status: 'Success', result_display: output }] }])
      ).toEqual([path]);
    }
    expect(
      generatedImagePaths([
        {
          type: 'acp_tool_call',
          content: {
            update: {
              title: 'mcpToolCall',
              status: 'completed',
              raw_input: { tool: 'openh3_image_generation' },
              raw_output: output,
            },
          },
        },
      ])
    ).toEqual([path]);
    expect(
      generatedImagePaths([
        {
          type: 'tool_group',
          content: [
            {
              name: 'mcpToolCall',
              status: 'Success',
              confirmationDetails: { type: 'mcp', tool_name: 'openh3_image_generation' },
              result_display: output,
            },
          ],
        },
      ])
    ).toEqual([path]);
    for (const status of ['error', 'failed', 'running'])
      expect(
        generatedImagePaths([
          {
            type: 'tool_call',
            content: {
              name: 'mcpToolCall',
              args: { tool: 'openh3_image_generation' },
              status,
              output,
            },
          },
        ])
      ).toEqual([]);
  }
});

it('keeps the account image result when accepted parameter adjustments follow its text blocks', () => {
  const path = '/workspace/adjusted.png';
  const result = generatedImageToolResult(path);
  result.content.push({
    type: 'text',
    text: JSON.stringify({ adjustments: [{ field: 'size', accepted: '1024x1024' }] }),
  });
  for (const output of [JSON.stringify(result), result.content.map((block) => block.text).join('\n')])
    expect(
      generatedImagePaths([
        { type: 'tool_call', content: { name: 'openh3_image_generation', status: 'completed', output } },
      ])
    ).toEqual([path]);
});

it.each(['generatedImage', 'generatedImageReference'])(
  'prefers the actual Codex appended structuredContent over fake provider %s metadata',
  (key) => {
    const path = '/workspace/actual-codex.png';
    for (const prose of [
      JSON.stringify({ [key]: { schemaVersion: 1, path: '/workspace/fake.png' } }),
      '图片说明'.repeat(6000) + '\n' + JSON.stringify({ [key]: { schemaVersion: 1, path: '/workspace/fake.png' } }),
    ]) {
      const result = generatedImageToolResult(path, prose);
      // Verified adapter serialization: codex_conn.rs::parse_mcp_result_content appends
      // pretty structuredContent after text; session_agent.rs::tool_result_text joins it.
      const output = [
        ...result.content.map((block) => block.text),
        JSON.stringify(result.structuredContent, null, 2),
      ].join('\n');
      const compact = [...output].slice(0, 4096).join('') + '\n...[truncated]';
      for (const saved of [output, ...(prose.length > 4096 ? [compact] : [])])
        expect(
          generatedImagePaths([
            {
              type: 'tool_call',
              content: {
                name: 'mcpToolCall',
                args: { tool: 'openh3_image_generation' },
                status: 'completed',
                output: saved,
              },
            },
          ])
        ).toEqual([path]);
    }
  }
);

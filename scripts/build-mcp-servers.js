#!/usr/bin/env node
/**
 * Build builtin MCP server CJS bundles with a staged native image runtime.
 *
 * electron-vite's externalizeDepsPlugin leaves all npm packages as require()
 * calls, which works for Electron's main process (ASAR virtual FS patches
 * require()) but fails when an external `node` process runs the script from
 * app.asar.unpacked — there is no ASAR support there.
 *
 * This script uses esbuild's programmatic API (instead of CLI flags) to avoid
 * shell-quoting issues with special characters in --define values.
 */

const esbuild = require('esbuild');
const path = require('path');
const { stageSharpRuntime } = require('../packages/shared-scripts/src/prepare-sharp-runtime');

const ROOT = path.resolve(__dirname, '..');

const SHARED_OPTIONS = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  // Sharp resolves platform-specific .node files and libvips at runtime.
  external: ['electron', 'sharp'],
  tsconfig: path.join(ROOT, 'tsconfig.json'),
  loader: { '.wasm': 'empty' },
  alias: {
    '@': path.join(ROOT, 'packages/desktop/src'),
    '@process': path.join(ROOT, 'packages/desktop/src/process'),
  },
};

async function buildMcpServers({ outputDir = path.join(ROOT, 'out/main') } = {}) {
  await Promise.all([
    esbuild.build({
      ...SHARED_OPTIONS,
      entryPoints: [path.join(ROOT, 'scripts/h3-install-worker.ts')],
      outfile: path.join(outputDir, 'h3-install-worker.js'),
    }),
    esbuild.build({
      ...SHARED_OPTIONS,
      entryPoints: [path.join(ROOT, 'packages/desktop/src/process/resources/builtinMcp/imageGenServer.ts')],
      outfile: path.join(outputDir, 'builtin-mcp-image-gen.js'),
    }),
    esbuild.build({
      ...SHARED_OPTIONS,
      entryPoints: [path.join(ROOT, 'packages/desktop/src/process/resources/builtinMcp/videoMediaServer.ts')],
      outfile: path.join(outputDir, 'builtin-mcp-video-media.js'),
    }),
    esbuild.build({
      ...SHARED_OPTIONS,
      entryPoints: [path.join(ROOT, 'packages/desktop/src/process/resources/builtinMcp/browserServer.ts')],
      outfile: path.join(outputDir, 'builtin-mcp-browser.js'),
    }),
    esbuild.build({
      ...SHARED_OPTIONS,
      external: [...SHARED_OPTIONS.external, 'better-sqlite3'],
      entryPoints: [path.join(ROOT, 'scripts/media-service.ts')],
      outfile: path.join(outputDir, 'media-service.js'),
    }),
  ]);
  await stageSharpRuntime({ projectRoot: ROOT, destination: path.join(outputDir, 'node_modules') });
}

if (require.main === module)
  buildMcpServers().catch((err) => {
    console.error('MCP server build failed:', err);
    process.exit(1);
  });

module.exports = { buildMcpServers };

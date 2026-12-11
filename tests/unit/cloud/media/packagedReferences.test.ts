import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import sharp from 'sharp';

const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, '../../../..');
const {
  stageSharpRuntime,
  verifySharpRuntime,
} = require('../../../../packages/shared-scripts/src/prepare-sharp-runtime.js');
let directory: string;
beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'packaged-reference-'));
});
afterEach(async () => {
  await fs.rm(directory, { recursive: true, force: true });
});

async function assertPhysicalTree(filename: string): Promise<void> {
  const stat = await fs.lstat(filename);
  expect(stat.isSymbolicLink()).toBe(false);
  if (stat.isDirectory())
    await Promise.all((await fs.readdir(filename)).map((name) => assertPhysicalTree(path.join(filename, name))));
}

describe('standalone reference codec packaging', () => {
  it('builds and starts copied image/video MCP bundles with only the staged native runtime', async () => {
    const { buildMcpServers } = require('../../../../scripts/build-mcp-servers.js');
    const outputDir = path.join(directory, 'build/out/main');
    await buildMcpServers({ outputDir });
    const packaged = path.join(directory, 'resources/app.asar.unpacked/out/main');
    await fs.cp(outputDir, packaged, { recursive: true, dereference: true });
    await fs.rm(path.join(directory, 'build'), { recursive: true, force: true });
    for (const name of ['builtin-mcp-image-gen.js', 'builtin-mcp-video-media.js']) {
      const child = spawnSync(process.execPath, [path.join(packaged, name)], {
        cwd: directory,
        env: {
          ...process.env,
          NODE_PATH: '',
          OPENH3_MEDIA_ACCOUNT_ONLY: '1',
          OPENH3_CREATION_KIND: name.includes('image') ? 'image' : 'video',
          OPENH3_CREATION_SOURCE: 'cloud',
          OPENH3_CREATION_MODEL: 'account-media:["fixture","offline"]',
          OPENH3_DESKTOP_MEDIA_CONTEXT: JSON.stringify({
            port: 9,
            publicKey: 'invalid-fixture-key',
            defaultsFile: path.join(directory, 'none.json'),
          }),
        },
        input:
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2024-11-05',
              capabilities: {},
              clientInfo: { name: 'package-smoke', version: '1' },
            },
          }) + '\n',
        encoding: 'utf8',
        timeout: 20000,
      });
      expect(child.error).toBeUndefined();
      expect(child.status).toBe(0);
      expect(child.stderr).toBe('');
      expect(child.stdout).toContain('"serverInfo"');
    }
  }, 60000);

  it('keeps the staged native dependency tree included and unpacked in the desktop package', async () => {
    const yaml = require('js-yaml');
    const config = yaml.load(await fs.readFile(path.join(root, 'packages/desktop/electron-builder.yml'), 'utf8'));
    expect(config.files).toContain('out/main/node_modules/**/*');
    expect(config.asarUnpack).toContain('out/main/node_modules/**/*');
    expect(config.files.indexOf('out/main/node_modules/**/*')).toBeGreaterThan(
      config.files.indexOf('!**/node_modules/{@img,@emnapi}/**')
    );
    const builderRequire = createRequire(require.resolve('electron-builder/package.json'));
    const { getMainFileMatchers, FileMatcher } = builderRequire('app-builder-lib/out/fileMatcher');
    const matcher = getMainFileMatchers(
      directory,
      path.join(directory, 'destination'),
      (value: string) => value,
      {},
      {
        info: {
          projectDir: directory,
          buildResourcesDir: 'resources',
          config,
          debugLogger: { isEnabled: false },
        },
      },
      path.join(directory, 'dist'),
      false
    )[0];
    const unpack = new FileMatcher(directory, directory, (value: string) => value, config.asarUnpack).createFilter();
    for (const relative of [
      'out/main/node_modules/sharp/lib/index.js',
      'out/main/node_modules/@img/colour/index.cjs',
      'out/main/node_modules/@img/sharp-win32-x64/lib/sharp-win32-x64.node',
      'out/main/node_modules/@img/sharp-win32-x64/lib/libvips-42.dll',
      'out/main/node_modules/@img/sharp-libvips-darwin-arm64/lib/libvips-cpp.8.dylib',
      'out/main/node_modules/@img/sharp-libvips-linux-x64/lib/libvips-cpp.so.8',
    ]) {
      const filename = path.join(directory, relative);
      const stat = { isDirectory: () => false };
      expect(matcher.createFilter()(filename, stat), relative).toBe(true);
      expect(unpack(filename, stat), relative).toBe(true);
    }
  });

  it('stages an independent native Sharp dependency closure without package-manager links', async () => {
    const destination = path.join(directory, 'app.asar.unpacked/out/main/node_modules');
    await stageSharpRuntime({ projectRoot: root, destination });
    await assertPhysicalTree(destination);
    verifySharpRuntime({ destination, platform: process.platform, arch: process.arch });
    const script = path.join(path.dirname(destination), 'smoke.cjs');
    await fs.writeFile(
      script,
      "require('sharp')({create:{width:24,height:12,channels:3,background:'#123456'}}).jpeg().toBuffer().then(b=>process.stdout.write(String(b.length))).catch(()=>process.exit(1));"
    );
    const output = execFileSync(process.execPath, [script], {
      cwd: directory,
      env: { ...process.env, NODE_PATH: '' },
      encoding: 'utf8',
      timeout: 20000,
    });
    expect(Number(output)).toBeGreaterThan(0);
  });

  it.each([
    ['win32', 'x64'],
    ['win32', 'arm64'],
    ['darwin', 'x64'],
    ['darwin', 'arm64'],
    ['linux', 'x64'],
    ['linux', 'arm64'],
  ])('requires the target native addon and libvips for %s-%s', async (platform, arch) => {
    const destination = path.join(directory, 'node_modules');
    const addon = path.join(destination, '@img', `sharp-${platform}-${arch}`);
    await fs.mkdir(path.join(addon, 'lib'), { recursive: true });
    await fs.writeFile(path.join(addon, 'package.json'), JSON.stringify({ name: `@img/sharp-${platform}-${arch}` }));
    await fs.writeFile(path.join(addon, 'lib', `sharp-${platform}-${arch}.node`), 'fixture');
    await fs.mkdir(path.join(destination, 'sharp'), { recursive: true });
    await fs.writeFile(path.join(destination, 'sharp/package.json'), '{"name":"sharp"}');
    if (platform === 'win32') {
      await fs.writeFile(path.join(addon, 'lib', 'libvips-42.dll'), 'fixture');
      await fs.writeFile(path.join(addon, 'lib', 'libvips-cpp-8.17.3.dll'), 'fixture');
    } else {
      expect(() => verifySharpRuntime({ destination, platform, arch })).toThrow('SHARP_RUNTIME_TARGET_MISSING');
      const libvips = path.join(destination, '@img', `sharp-libvips-${platform}-${arch}`);
      await fs.mkdir(path.join(libvips, 'lib'), { recursive: true });
      await fs.writeFile(path.join(libvips, 'package.json'), '{}');
      await fs.writeFile(
        path.join(libvips, 'lib', platform === 'darwin' ? 'libvips-cpp.8.17.3.dylib' : 'libvips-cpp.so.8.17.3'),
        'fixture'
      );
    }
    expect(() => verifySharpRuntime({ destination, platform, arch })).not.toThrow();
    await fs.rm(path.join(addon, 'lib', `sharp-${platform}-${arch}.node`));
    expect(() => verifySharpRuntime({ destination, platform, arch })).toThrow('SHARP_RUNTIME_TARGET_MISSING');
  });

  it('rejects an incomplete Windows runtime whose dependent DLLs were excluded', async () => {
    const destination = path.join(directory, 'node_modules');
    const addon = path.join(destination, '@img/sharp-win32-x64/lib');
    await fs.mkdir(addon, { recursive: true });
    await fs.mkdir(path.join(destination, 'sharp'), { recursive: true });
    await fs.writeFile(path.join(destination, 'sharp/package.json'), '{"name":"sharp"}');
    await fs.writeFile(path.join(addon, 'sharp-win32-x64.node'), 'fixture');
    expect(() => verifySharpRuntime({ destination, platform: 'win32', arch: 'x64' })).toThrow(
      'SHARP_RUNTIME_TARGET_MISSING'
    );
  });

  it('prepares an actual image from a copied bundle outside the source checkout', async () => {
    const esbuild = require('esbuild');
    const main = path.join(directory, 'build/out/main');
    await fs.mkdir(main, { recursive: true });
    await stageSharpRuntime({ projectRoot: root, destination: path.join(main, 'node_modules') });
    await esbuild.build({
      entryPoints: [path.join(root, 'packages/desktop/src/process/services/media/cloud/referenceImages.ts')],
      outfile: path.join(main, 'referenceImages.cjs'),
      bundle: true,
      platform: 'node',
      format: 'cjs',
      external: ['sharp'],
    });
    const packaged = path.join(directory, 'resources/app.asar.unpacked/out/main');
    await fs.cp(main, packaged, { recursive: true, dereference: true });
    await fs.rm(path.join(directory, 'build'), { recursive: true, force: true });
    await fs.writeFile(
      path.join(packaged, 'smoke.cjs'),
      "require('./referenceImages.cjs').prepareAccountReferences(process.argv[2],[{path:'phone.png',role:'reference'}],{max_count:4,max_bytes:4194304,max_total_bytes:16777216,mime_types:['image/jpeg','image/png','image/webp']}).then(r=>process.stdout.write(JSON.stringify(r))).catch(()=>process.exit(1));"
    );
    await fs.writeFile(
      path.join(directory, 'phone.png'),
      await sharp({ create: { width: 3000, height: 1500, channels: 3, background: '#abc123' } })
        .png()
        .toBuffer()
    );
    const output = execFileSync(process.execPath, [path.join(packaged, 'smoke.cjs'), directory], {
      cwd: directory,
      env: { ...process.env, NODE_PATH: '' },
      encoding: 'utf8',
      timeout: 20000,
    });
    const [reference] = JSON.parse(output);
    expect(reference.mime_type).toBe('image/jpeg');
    expect(await sharp(Buffer.from(reference.data, 'base64')).metadata()).toMatchObject({ width: 2048, height: 1024 });
  });
});

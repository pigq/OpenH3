import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';
import yaml from 'js-yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { validateUpdateReleaseAssets } from '../../../scripts/validate-update-release-assets.mjs';

const roots = new Set();

const makeReleaseDirectory = (mutate) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openh3-release-assets-'));
  roots.add(directory);
  const files = [
    ['latest.yml', 'OpenH3-3.0.8-win-x64.exe'],
    ['latest-win-arm64.yml', 'OpenH3-3.0.8-win-arm64.exe'],
    ['latest-mac.yml', 'OpenH3-3.0.8-mac-x64.dmg'],
    ['latest-arm64-mac.yml', 'OpenH3-3.0.8-mac-arm64.dmg'],
    ['latest-linux.yml', 'OpenH3-3.0.8-linux-x64.deb'],
    ['latest-linux-arm64.yml', 'OpenH3-3.0.8-linux-arm64.deb'],
  ];
  const installerBytes = Buffer.from('installer bytes');
  const sha512 = crypto.createHash('sha512').update(installerBytes).digest('base64');
  for (const [manifestName, installerName] of files) {
    fs.writeFileSync(path.join(directory, installerName), installerBytes);
    const manifest = {
      version: '3.0.8',
      files: [{ url: installerName, sha512, size: installerBytes.length }],
      path: installerName,
      sha512,
    };
    if (manifestName.includes('mac')) {
      const zipName = installerName.replace('.dmg', '.zip');
      fs.writeFileSync(path.join(directory, zipName), installerBytes);
      manifest.files.push({ url: zipName, sha512, size: installerBytes.length });
    }
    fs.writeFileSync(path.join(directory, manifestName), yaml.dump(mutate?.(manifest, manifestName) ?? manifest));
  }
  return directory;
};

afterEach(() => {
  for (const directory of roots) fs.rmSync(directory, { recursive: true, force: true });
  roots.clear();
});

describe('validateUpdateReleaseAssets', () => {
  it('accepts all platform metadata when installer sizes and SHA-512 values match', () => {
    const directory = makeReleaseDirectory();
    expect(validateUpdateReleaseAssets({ directory, version: '3.0.8' })).toMatchObject({
      valid: true,
      version: '3.0.8',
    });
  });

  it.each(['two fixed installers', 'original and fixed installer'])(
    'rejects %s in the same Windows channel even when both hashes are valid',
    (scenario) => {
      const directory = makeReleaseDirectory();
      const metadataPath = path.join(directory, 'latest.yml');
      const manifest = yaml.load(fs.readFileSync(metadataPath, 'utf8'));
      const original = manifest.files[0];
      const names = [];
      for (const [index, bytes] of [Buffer.from('first rebuild'), Buffer.from('second rebuild')].entries()) {
        if (index === 0 && scenario === 'original and fixed installer') {
          names.push(original);
          continue;
        }
        const digest = crypto.createHash('sha256').update(bytes).digest('hex');
        const name = `OpenH3-3.0.8-win-x64-fixed-${digest.slice(0, 12)}.exe`;
        fs.writeFileSync(path.join(directory, name), bytes);
        names.push({
          url: name,
          size: bytes.length,
          sha512: crypto.createHash('sha512').update(bytes).digest('base64'),
        });
      }
      if (scenario === 'two fixed installers') fs.unlinkSync(path.join(directory, original.url));
      manifest.files = names;
      manifest.path = names[0].url;
      manifest.sha512 = names[0].sha512;
      fs.writeFileSync(metadataPath, yaml.dump(manifest));
      expect(() => validateUpdateReleaseAssets({ directory, version: '3.0.8' })).toThrow(/duplicate.*win\/x64.*exe/i);
    }
  );

  it('keeps one EXE and one MSI in the Windows channel', () => {
    const directory = makeReleaseDirectory();
    const metadataPath = path.join(directory, 'latest.yml');
    const manifest = yaml.load(fs.readFileSync(metadataPath, 'utf8'));
    const msi = { ...manifest.files[0], url: 'OpenH3-3.0.8-win-x64.msi' };
    fs.copyFileSync(path.join(directory, manifest.files[0].url), path.join(directory, msi.url));
    manifest.files.push(msi);
    fs.writeFileSync(metadataPath, yaml.dump(manifest));
    expect(validateUpdateReleaseAssets({ directory, version: '3.0.8' }).valid).toBe(true);
  });

  it('accepts content-hash replacement names for each matching channel', () => {
    const directory = makeReleaseDirectory();
    for (const metadata of fs.readdirSync(directory).filter((name) => name.endsWith('.yml'))) {
      const file = path.join(directory, metadata);
      const manifest = yaml.load(fs.readFileSync(file, 'utf8'));
      for (const entry of manifest.files) {
        const oldName = entry.url;
        const extension = path.extname(oldName);
        const digest = crypto
          .createHash('sha256')
          .update(fs.readFileSync(path.join(directory, oldName)))
          .digest('hex');
        entry.url = `${oldName.slice(0, -extension.length)}-fixed-${digest.slice(0, 12)}${extension}`;
        fs.renameSync(path.join(directory, oldName), path.join(directory, entry.url));
      }
      manifest.path = manifest.files[0].url;
      fs.writeFileSync(file, yaml.dump(manifest));
    }
    expect(validateUpdateReleaseAssets({ directory, version: '3.0.8' }).installerFiles).toBe(8);
  });

  it.each(['wrong hash', 'wrong architecture', 'wrong version', 'arbitrary suffix', 'path traversal'])(
    'rejects a replacement name with %s',
    (problem) => {
      const directory = makeReleaseDirectory();
      const oldName = 'OpenH3-3.0.8-win-x64.exe';
      const digest = crypto
        .createHash('sha256')
        .update(fs.readFileSync(path.join(directory, oldName)))
        .digest('hex');
      const name = {
        'wrong hash': 'OpenH3-3.0.8-win-x64-fixed-000000000000.exe',
        'wrong architecture': `OpenH3-3.0.8-win-arm64-fixed-${digest.slice(0, 12)}.exe`,
        'wrong version': `OpenH3-3.0.7-win-x64-fixed-${digest.slice(0, 12)}.exe`,
        'arbitrary suffix': 'OpenH3-3.0.8-win-x64-fixed-latest.exe',
        'path traversal': `../OpenH3-3.0.8-win-x64-fixed-${digest.slice(0, 12)}.exe`,
      }[problem];
      const manifestPath = path.join(directory, 'latest.yml');
      const manifest = yaml.load(fs.readFileSync(manifestPath, 'utf8'));
      if (problem !== 'path traversal') fs.renameSync(path.join(directory, oldName), path.join(directory, name));
      manifest.path = name;
      manifest.files[0].url = name;
      fs.writeFileSync(manifestPath, yaml.dump(manifest));
      expect(() => validateUpdateReleaseAssets({ directory, version: '3.0.8' })).toThrow();
    }
  );

  it('accepts a Windows x64-only release without requiring unpublished platform metadata', () => {
    const directory = makeReleaseDirectory();
    for (const name of fs.readdirSync(directory)) {
      if (!['latest.yml', 'OpenH3-3.0.8-win-x64.exe'].includes(name)) fs.unlinkSync(path.join(directory, name));
    }
    expect(validateUpdateReleaseAssets({ directory, version: '3.0.8' })).toEqual({
      valid: true,
      version: '3.0.8',
      metadataFiles: 1,
      installerFiles: 1,
    });
  });

  it('rejects dropping a published target during a same-version redistribution', () => {
    const directory = makeReleaseDirectory();
    for (const name of fs.readdirSync(directory)) {
      if (!['latest-linux.yml', 'OpenH3-3.0.8-linux-x64.deb'].includes(name)) fs.unlinkSync(path.join(directory, name));
    }
    const publishedIndex = {
      schemaVersion: 1,
      release: { version: '3.0.8' },
      assets: [{ name: 'OpenH3-3.0.8-win-x64.exe' }],
    };
    expect(() => validateUpdateReleaseAssets({ directory, version: '3.0.8', publishedIndex })).toThrow(
      /missing.*win\/x64/i
    );
    expect(validateUpdateReleaseAssets({ directory, version: '3.0.8' }).valid).toBe(true);
    expect(
      validateUpdateReleaseAssets({
        directory,
        version: '3.0.8',
        publishedIndex: { ...publishedIndex, release: { version: '3.0.7' } },
      }).valid
    ).toBe(true);
  });

  it('accepts a same-version rebuild that retains every published target', () => {
    const directory = makeReleaseDirectory();
    expect(
      validateUpdateReleaseAssets({
        directory,
        version: '3.0.8',
        publishedIndex: {
          schemaVersion: 1,
          release: { version: '3.0.8' },
          assets: [{ name: 'OpenH3-3.0.8-win-x64.exe' }, { name: 'OpenH3-3.0.8-linux-arm64.deb' }],
        },
      }).valid
    ).toBe(true);
  });

  it('rejects an installer whose platform metadata is missing', () => {
    const directory = makeReleaseDirectory();
    fs.unlinkSync(path.join(directory, 'latest-win-arm64.yml'));
    expect(() => validateUpdateReleaseAssets({ directory, version: '3.0.8' })).toThrow(/metadata/i);
  });

  it('rejects an additional installer that is not referenced by any platform metadata', () => {
    const directory = makeReleaseDirectory();
    fs.writeFileSync(path.join(directory, 'OpenH3-3.0.8-win-x64.msi'), 'unreferenced installer');
    expect(() => validateUpdateReleaseAssets({ directory, version: '3.0.8' })).toThrow(/metadata/i);
  });

  it('rejects an empty release directory', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openh3-release-assets-'));
    roots.add(directory);
    expect(() => validateUpdateReleaseAssets({ directory, version: '3.0.8' })).toThrow(/metadata/i);
  });

  it('rejects channel files that all reference the same Windows x64 installer', () => {
    const directory = makeReleaseDirectory((manifest) => ({
      ...manifest,
      path: 'OpenH3-3.0.8-win-x64.exe',
      files: [{ ...manifest.files[0], url: 'OpenH3-3.0.8-win-x64.exe' }],
    }));
    expect(() => validateUpdateReleaseAssets({ directory, version: '3.0.8' })).toThrow(/platform|arch/i);
  });

  it.each([
    [
      'wrong metadata version',
      (manifest, name) => (name === 'latest.yml' ? { ...manifest, version: '3.0.7' } : manifest),
    ],
    [
      'wrong SHA-512',
      (manifest, name) =>
        name === 'latest.yml' ? { ...manifest, files: [{ ...manifest.files[0], sha512: 'wrong' }] } : manifest,
    ],
    [
      'missing indicated blockmap',
      (manifest, name) =>
        name === 'latest.yml' ? { ...manifest, files: [{ ...manifest.files[0], blockMapSize: 5 }] } : manifest,
    ],
  ])('rejects %s', (label, mutate) => {
    const directory = makeReleaseDirectory(mutate);
    if (label === 'missing indicated blockmap') {
      expect(() => validateUpdateReleaseAssets({ directory, version: '3.0.8' })).toThrow(/blockmap/i);
    } else {
      expect(() => validateUpdateReleaseAssets({ directory, version: '3.0.8' })).toThrow();
    }
  });

  it('rejects a metadata reference to a missing installer', () => {
    const directory = makeReleaseDirectory((manifest, name) =>
      name === 'latest.yml' ? { ...manifest, files: [{ ...manifest.files[0], url: 'missing.exe' }] } : manifest
    );
    expect(() => validateUpdateReleaseAssets({ directory, version: '3.0.8' })).toThrow(/missing/i);
  });

  it('rejects a blockmap that has no matching installer', () => {
    const directory = makeReleaseDirectory();
    fs.writeFileSync(path.join(directory, 'orphan.exe.blockmap'), 'blockmap');
    expect(() => validateUpdateReleaseAssets({ directory, version: '3.0.8' })).toThrow(/blockmap/i);
  });

  it('rejects a release index whose installer digest differs from the downloaded file', () => {
    const directory = makeReleaseDirectory();
    fs.writeFileSync(
      path.join(directory, 'releases.json'),
      JSON.stringify({
        schemaVersion: 1,
        release: { version: '3.0.8', tagName: 'v3.0.8', prerelease: false, draft: false },
        assets: [{ name: 'OpenH3-3.0.8-win-x64.exe', size: 15, sha256: 'a'.repeat(64) }],
      })
    );
    expect(() => validateUpdateReleaseAssets({ directory, version: '3.0.8' })).toThrow(/index/i);
  });

  it('accepts a valid embedded blockmap without requiring an external blockmap file', () => {
    const directory = makeReleaseDirectory();
    const filePath = path.join(directory, 'OpenH3-3.0.8-win-x64.exe');
    const blockmap = deflateRawSync(Buffer.from(JSON.stringify({ version: '2', files: [] })));
    const footer = Buffer.alloc(4);
    footer.writeUInt32BE(blockmap.length);
    const bytes = Buffer.concat([fs.readFileSync(filePath), blockmap, footer]);
    fs.writeFileSync(filePath, bytes);
    const manifestPath = path.join(directory, 'latest.yml');
    const manifest = yaml.load(fs.readFileSync(manifestPath, 'utf8'));
    manifest.files[0].size = bytes.length;
    manifest.files[0].sha512 = crypto.createHash('sha512').update(bytes).digest('base64');
    manifest.files[0].blockMapSize = blockmap.length;
    manifest.sha512 = manifest.files[0].sha512;
    fs.writeFileSync(manifestPath, yaml.dump(manifest));
    expect(validateUpdateReleaseAssets({ directory, version: '3.0.8' }).valid).toBe(true);
  });
});

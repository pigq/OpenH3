import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { verifyReviewedOssReplacement } from '../../../.github/release-replacement/verifyManifest.mjs';

const oldName = 'OpenH3-3.1.7-win-x64.exe';
const desired = { name: 'OpenH3-3.1.7-win-x64-fixed-bbbbbbbbbbbb.exe', sha256: 'b'.repeat(64) };
const oldObject = {
  name: oldName,
  sha256: 'a'.repeat(64),
  size: 123,
  crc64ecma: '123456789',
  cacheControl: 'public, max-age=31536000, immutable',
  contentType: 'application/vnd.microsoft.portable-executable',
  contentDisposition: `attachment; filename="${oldName}"`,
};
const manifest = () => ({
  schemaVersion: 1,
  version: '3.1.7',
  priorSourceCommit: '0'.repeat(40),
  priorReleaseId: 472458305,
  priorPublishedAt: '2026-12-08T05:46:27Z',
  preservedObjects: [{ ...oldObject }],
});
const inputs = (value = manifest()) => {
  const manifestBytes = Buffer.from(JSON.stringify(value));
  return {
    manifestBytes,
    expectedManifestSha256: crypto.createHash('sha256').update(manifestBytes).digest('hex'),
    version: '3.1.7',
    eventName: 'workflow_dispatch',
    approvedSourceCommit: '1'.repeat(40),
    workflowSourceCommit: '1'.repeat(40),
    releaseSourceCommit: '1'.repeat(40),
    desiredAssets: [{ ...desired }],
  };
};
const roots = new Set();
afterEach(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  roots.clear();
});

describe('reviewed immutable release replacement', () => {
  it('requires explicit manifest and source input even when an audited file exists', () => {
    expect(verifyReviewedOssReplacement({ ...inputs(), expectedManifestSha256: '', approvedSourceCommit: '' })).toEqual(
      []
    );
    expect(() => verifyReviewedOssReplacement({ ...inputs(), approvedSourceCommit: '' })).toThrow(/source|input/i);
    expect(() => verifyReviewedOssReplacement({ ...inputs(), expectedManifestSha256: '' })).toThrow(/manifest|input/i);
  });

  it('authorizes exactly the reviewed old objects for a manually selected exact source', () => {
    expect(verifyReviewedOssReplacement(inputs())).toEqual([oldObject]);
  });

  it('rejects a Linux-only replacement for the actually reviewed Windows publication', () => {
    const manifestBytes = fs.readFileSync('.github/release-replacement/3.1.7.json');
    expect(() =>
      verifyReviewedOssReplacement({
        ...inputs(),
        manifestBytes,
        expectedManifestSha256: crypto.createHash('sha256').update(manifestBytes).digest('hex'),
        desiredAssets: [{ ...desired, name: desired.name.replace('win-x64', 'linux-x64').replace('.exe', '.deb') }],
      })
    ).toThrow(/missing.*win\/x64/i);
  });

  it('rejects two replacement installers for the same target and format', () => {
    expect(() =>
      verifyReviewedOssReplacement({
        ...inputs(),
        desiredAssets: [
          desired,
          { name: desired.name.replaceAll('bbbbbbbbbbbb', 'cccccccccccc'), sha256: 'c'.repeat(64) },
        ],
      })
    ).toThrow(/duplicate.*win\/x64.*exe/i);
  });

  it('writes only verified objects and clears a prior allowlist when replacement is not requested', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openh3-replacement-cli-'));
    roots.add(root);
    fs.mkdirSync(path.join(root, 'dist'));
    const config = inputs();
    const manifestBytes = fs.readFileSync('.github/release-replacement/3.1.7.json');
    const historical = JSON.parse(manifestBytes).preservedObjects[0];
    const bytes = Buffer.from('final signed installer fixture');
    const digest = crypto.createHash('sha256').update(bytes).digest('hex');
    fs.writeFileSync(path.join(root, 'dist', `OpenH3-3.1.7-win-x64-fixed-${digest.slice(0, 12)}.exe`), bytes);
    const output = path.join(root, 'verified.tsv');
    const env = {
      ...process.env,
      REPLACEMENT_MANIFEST_SHA256: crypto.createHash('sha256').update(manifestBytes).digest('hex'),
      REPLACEMENT_SOURCE_COMMIT: config.approvedSourceCommit,
      REPLACEMENT_EVENT_NAME: config.eventName,
      WORKFLOW_SOURCE_COMMIT: config.workflowSourceCommit,
      RELEASE_SOURCE_COMMIT: config.releaseSourceCommit,
    };
    const run = (overrides = {}) =>
      spawnSync(
        process.execPath,
        [path.resolve('.github/release-replacement/verifyManifest.mjs'), '3.1.7', 'dist', output],
        { cwd: root, env: { ...env, ...overrides }, encoding: 'utf8' }
      );
    expect(run().status).toBe(0);
    expect(fs.readFileSync(output, 'utf8')).toBe(Object.values(historical).join('\t') + '\n');
    expect(run({ WORKFLOW_SOURCE_COMMIT: '2'.repeat(40) }).status).not.toBe(0);
    expect(run({ REPLACEMENT_MANIFEST_SHA256: '', REPLACEMENT_SOURCE_COMMIT: '' }).status).toBe(0);
    expect(fs.readFileSync(output, 'utf8')).toBe('');
  });

  it.each([
    ['automatic release event', { eventName: 'release' }],
    ['wrong manifest digest', { expectedManifestSha256: 'f'.repeat(64) }],
    ['different workflow code', { workflowSourceCommit: '2'.repeat(40) }],
    ['different release tag code', { releaseSourceCommit: '2'.repeat(40) }],
    ['unsafe approved source', { approvedSourceCommit: '../main' }],
    ['canonical replacement URL', { desiredAssets: [{ name: oldName, sha256: 'b'.repeat(64) }] }],
    [
      'wrong content suffix',
      { desiredAssets: [{ ...desired, name: desired.name.replace('bbbbbbbbbbbb', 'cccccccccccc') }] },
    ],
    ['arbitrary replacement name', { desiredAssets: [{ ...desired, name: 'arbitrary-fixed-bbbbbbbbbbbb.exe' }] }],
    [
      'replacement for another version',
      { desiredAssets: [{ ...desired, name: desired.name.replace('3.1.7', '3.1.6') }] },
    ],
    ['no new assets', { desiredAssets: [] }],
  ])('rejects %s', (_label, overrides) => {
    expect(() => verifyReviewedOssReplacement({ ...inputs(), ...overrides })).toThrow();
  });

  it.each([
    [
      'wrong version',
      (value) => {
        value.version = '3.1.6';
      },
    ],
    [
      'unknown field',
      (value) => {
        value.allowOverwrite = true;
      },
    ],
    [
      'duplicate object',
      (value) => {
        value.preservedObjects.push(value.preservedObjects[0]);
      },
    ],
    [
      'unsafe path',
      (value) => {
        value.preservedObjects[0].name = '../escape.exe';
      },
    ],
    [
      'mutable metadata',
      (value) => {
        value.preservedObjects[0].name = 'latest.yml';
      },
    ],
    [
      'bad checksum',
      (value) => {
        value.preservedObjects[0].sha256 = 'bad';
      },
    ],
    [
      'bad size',
      (value) => {
        value.preservedObjects[0].size = -1;
      },
    ],
    [
      'bad CRC64',
      (value) => {
        value.preservedObjects[0].crc64ecma = '18446744073709551616';
      },
    ],
    [
      'mutable cache',
      (value) => {
        value.preservedObjects[0].cacheControl = 'no-store';
      },
    ],
    [
      'header injection',
      (value) => {
        value.preservedObjects[0].contentType += '\nInjected: yes';
      },
    ],
    [
      'wrong attachment name',
      (value) => {
        value.preservedObjects[0].contentDisposition = 'attachment; filename="other.exe"';
      },
    ],
    [
      'no historical objects',
      (value) => {
        value.preservedObjects = [];
      },
    ],
    [
      'same source as replacement',
      (value) => {
        value.priorSourceCommit = '1'.repeat(40);
      },
    ],
  ])('rejects audited manifest with %s', (_label, mutate) => {
    const value = manifest();
    mutate(value);
    expect(() => verifyReviewedOssReplacement(inputs(value))).toThrow();
  });

  it('pins the actually preserved original 3.1.7 publication without credentials', () => {
    const manifestBytes = fs.readFileSync('.github/release-replacement/3.1.7.json');
    const value = JSON.parse(manifestBytes);
    expect(value.priorSourceCommit).toBe('047f8beeee348d16845d55387dd4d2430ff26dbb');
    expect(value.preservedObjects).toEqual([
      {
        ...oldObject,
        sha256: 'f36d63a5909258b7418c7606dce0a95dbafe42a32d3976096b22295af0cb4f02',
        size: 425480680,
        crc64ecma: '5857092136341150459',
      },
    ]);
    expect(
      verifyReviewedOssReplacement({
        ...inputs(),
        manifestBytes,
        expectedManifestSha256: crypto.createHash('sha256').update(manifestBytes).digest('hex'),
      })
    ).toEqual(value.preservedObjects);
  });
});

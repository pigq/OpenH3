import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  isManualMacPreviewAsset,
  removeManualMacPreviewAssets,
} from '../../../.github/release-replacement/assetNames.mjs';

const roots = new Set();
afterEach(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  roots.clear();
});

describe('manual Mac preview filenames', () => {
  it.each(['arm64', 'x64'])('recognizes canonical and fixed %s previews only', (arch) => {
    const base = `OpenH3-3.1.7-mac-${arch}-preview`;
    expect(isManualMacPreviewAsset(`${base}.dmg`, '3.1.7')).toBe(true);
    expect(isManualMacPreviewAsset(`${base}-fixed-0123456789ab.dmg`, '3.1.7')).toBe(true);
    for (const name of [
      `../${base}.dmg`,
      `${base}-fixed-latest.dmg`,
      `${base}-fixed-0123456789ab.dmg.exe`,
      `${base}.zip`,
    ]) {
      expect(isManualMacPreviewAsset(name, '3.1.7')).toBe(false);
    }
    expect(isManualMacPreviewAsset(`${base}.dmg`, '3.1.6')).toBe(false);
    expect(isManualMacPreviewAsset(`${base}.dmg`, '3.1.7.*')).toBe(false);
  });

  it('removes only exact manual previews before automatic distribution', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openh3-preview-filter-'));
    roots.add(root);
    const removed = ['OpenH3-3.1.7-mac-arm64-preview.dmg', 'OpenH3-3.1.7-mac-x64-preview-fixed-0123456789ab.dmg'];
    const kept = [
      'OpenH3-3.1.7-mac-arm64.zip',
      'OpenH3-3.1.7-mac-arm64-fixed-0123456789ab.dmg',
      'OpenH3-3.1.6-mac-x64-preview.dmg',
    ];
    for (const name of [...removed, ...kept]) fs.writeFileSync(path.join(root, name), 'fixture');
    expect(removeManualMacPreviewAssets({ directory: root, version: '3.1.7' }).sort()).toEqual(removed.sort());
    expect(fs.readdirSync(root).sort()).toEqual(kept.sort());
  });
});

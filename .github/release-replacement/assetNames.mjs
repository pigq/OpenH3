import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const isStableVersion = (version) => /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version);

/** Manual previews have no automatic update channel, including fixed rebuilds. */
export const isManualMacPreviewAsset = (name, version) => {
  if (typeof name !== 'string' || !isStableVersion(version)) return false;
  return ['arm64', 'x64'].some((arch) => {
    const prefix = `OpenH3-${version}-mac-${arch}-preview`;
    return (
      name === `${prefix}.dmg` ||
      (name.startsWith(prefix) && /^-fixed-[a-f0-9]{12}\.dmg$/.test(name.slice(prefix.length)))
    );
  });
};

/** Remove only recognized preview files from a downloaded automatic-update set. */
export const removeManualMacPreviewAssets = ({ directory, version }) => {
  if (!isStableVersion(version)) throw new Error('Invalid stable release version');
  const removed = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !isManualMacPreviewAsset(entry.name, version)) continue;
    fs.unlinkSync(path.join(directory, entry.name));
    removed.push(entry.name);
  }
  return removed;
};

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [directory, version, ...extra] = process.argv.slice(2);
  if (!directory || !version || extra.length)
    throw new Error('Usage: node .github/release-replacement/assetNames.mjs <directory> <version>');
  for (const name of removeManualMacPreviewAssets({ directory, version }))
    console.log(`Excluded manual preview ${name}`);
}

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const isStableVersion = (version) => /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version);

/** Identify one automatic-update target and installer format, including historical Linux names. */
export const releaseAssetTarget = (name, version) => {
  if (typeof name !== 'string' || !isStableVersion(version)) return null;
  const installer = name.endsWith('.blockmap') ? name.slice(0, -9) : name;
  const prefix = `OpenH3-${version}`;
  if (!installer.startsWith(prefix)) return null;
  const suffix = installer.slice(prefix.length);
  const canonical = /^-(win|mac|linux)-(x64|arm64)(?:-fixed-[a-f0-9]{12})?(\.(?:exe|msi|dmg|zip|deb|rpm))$/.exec(
    suffix
  );
  if (canonical) return `${canonical[1]}/${canonical[2]}/${canonical[3]}`;
  if (suffix === '.deb') return 'linux/x64/.deb';
  if (suffix === '-arm64.deb') return 'linux/arm64/.deb';
  return null;
};

/** One format per target keeps automatic updates and manual downloads on the same build. */
export const uniqueReleaseAssetTargets = (assets, version) => {
  const targets = new Map();
  for (const asset of assets) {
    const target = releaseAssetTarget(asset.name, version);
    if (!target) continue;
    if (targets.has(target))
      throw new Error(`Duplicate installer for ${target}: ${targets.get(target)} and ${asset.name}`);
    targets.set(target, asset.name);
  }
  return targets;
};

/** A same-version index must retain every published target and installer format. */
export const verifyPublishedReleaseTargets = (publishedIndex, desiredAssets, version) => {
  if (publishedIndex?.release?.version !== version) return;
  if (publishedIndex.schemaVersion !== 1 || !Array.isArray(publishedIndex.assets) || !publishedIndex.assets.length)
    throw new Error('Invalid published stable index assets');
  const desiredTargets = uniqueReleaseAssetTargets(desiredAssets, version);
  for (const asset of publishedIndex.assets) {
    const target = releaseAssetTarget(asset?.name, version);
    if (!target) throw new Error('Published stable index has an unrecognized installer target');
    if (!desiredTargets.has(target)) throw new Error(`Replacement is missing published installer for ${target}`);
  }
};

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

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { releaseAssetTarget, uniqueReleaseAssetTargets } from './assetNames.mjs';

const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const sha256Pattern = /^[a-f0-9]{64}$/;
const commitPattern = /^[a-f0-9]{40}$/;
const installerExtensions = new Set(['.exe', '.msi', '.dmg', '.zip', '.deb', '.rpm']);
const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};
const exactKeys = (value, keys) =>
  value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));
const safeObjectName = (name) =>
  typeof name === 'string' &&
  /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) &&
  installerExtensions.has(path.extname(name.endsWith('.blockmap') ? name.slice(0, -9) : name));

/** A manual, source-bound allowlist preserves old immutable bytes without authorizing overwrites. */
export const verifyReviewedOssReplacement = ({
  manifestBytes,
  expectedManifestSha256,
  version,
  eventName,
  approvedSourceCommit,
  workflowSourceCommit,
  releaseSourceCommit,
  desiredAssets,
}) => {
  if (!expectedManifestSha256 && !approvedSourceCommit) return [];
  assert(eventName === 'workflow_dispatch', 'Reviewed replacement requires a manual workflow dispatch');
  assert(sha256Pattern.test(expectedManifestSha256), 'Replacement manifest SHA-256 input is required');
  assert(commitPattern.test(approvedSourceCommit), 'Replacement source commit input is required');
  assert(
    approvedSourceCommit === workflowSourceCommit && approvedSourceCommit === releaseSourceCommit,
    'Replacement source must match the workflow source and resolved release tag'
  );
  assert(Buffer.isBuffer(manifestBytes), 'Reviewed replacement manifest is missing');
  assert(
    crypto.createHash('sha256').update(manifestBytes).digest('hex') === expectedManifestSha256,
    'Reviewed replacement manifest SHA-256 does not match the input'
  );
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  assert(
    exactKeys(manifest, [
      'schemaVersion',
      'version',
      'priorSourceCommit',
      'priorReleaseId',
      'priorPublishedAt',
      'preservedObjects',
    ]),
    'Invalid reviewed replacement manifest'
  );
  assert(
    manifest.schemaVersion === 1 && stableVersion.test(version) && manifest.version === version,
    'Reviewed replacement version does not match the release'
  );
  assert(
    commitPattern.test(manifest.priorSourceCommit) && manifest.priorSourceCommit !== approvedSourceCommit,
    'Replacement must identify the prior source commit'
  );
  assert(
    Number.isSafeInteger(manifest.priorReleaseId) && manifest.priorReleaseId > 0,
    'Invalid prior GitHub release id'
  );
  assert(
    typeof manifest.priorPublishedAt === 'string' &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(manifest.priorPublishedAt) &&
      Number.isFinite(Date.parse(manifest.priorPublishedAt)),
    'Invalid prior publication date'
  );
  assert(
    Array.isArray(manifest.preservedObjects) &&
      manifest.preservedObjects.length > 0 &&
      manifest.preservedObjects.length <= 100,
    'Reviewed replacement must identify its historical objects'
  );
  const names = new Set();
  for (const object of manifest.preservedObjects) {
    assert(
      exactKeys(object, ['name', 'sha256', 'size', 'crc64ecma', 'cacheControl', 'contentType', 'contentDisposition']),
      'Invalid historical object properties'
    );
    assert(safeObjectName(object.name) && !names.has(object.name), 'Unsafe or duplicate historical object name');
    names.add(object.name);
    assert(
      sha256Pattern.test(object.sha256) && Number.isSafeInteger(object.size) && object.size > 0,
      'Invalid historical object digest or size'
    );
    assert(
      typeof object.crc64ecma === 'string' &&
        /^(0|[1-9]\d*)$/.test(object.crc64ecma) &&
        BigInt(object.crc64ecma) <= 18446744073709551615n,
      'Invalid historical object CRC64'
    );
    assert(
      object.cacheControl === 'public, max-age=31536000, immutable',
      'Historical object must retain its immutable cache policy'
    );
    assert(
      typeof object.contentType === 'string' && /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/.test(object.contentType),
      'Invalid historical object content type'
    );
    assert(
      object.contentDisposition === `attachment; filename="${object.name}"`,
      'Invalid historical object attachment filename'
    );
  }
  assert(Array.isArray(desiredAssets) && desiredAssets.length > 0, 'Reviewed replacement has no new installers');
  for (const asset of desiredAssets) {
    assert(
      asset && sha256Pattern.test(asset.sha256) && safeObjectName(asset.name) && !names.has(asset.name),
      'Replacement must use a fresh immutable asset name'
    );
    const extension = path.extname(asset.name);
    const suffix = `-fixed-${asset.sha256.slice(0, 12)}${extension}`;
    const matchesRelease = ['win', 'mac', 'linux'].some((platform) =>
      ['x64', 'arm64'].some((arch) => asset.name === `OpenH3-${version}-${platform}-${arch}${suffix}`)
    );
    assert(
      installerExtensions.has(extension) && matchesRelease,
      'Replacement asset name must contain its final content SHA-256 prefix'
    );
  }
  const desiredTargets = uniqueReleaseAssetTargets(desiredAssets, version);
  for (const object of manifest.preservedObjects) {
    const target = releaseAssetTarget(object.name, version);
    assert(target, 'Historical object has an unrecognized installer target');
    assert(desiredTargets.has(target), `Replacement is missing historical installer for ${target}`);
  }
  return manifest.preservedObjects;
};

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const [version, directory, output, ...extra] = process.argv.slice(2);
    assert(
      stableVersion.test(version) && directory && output && !extra.length,
      'Usage: node .github/release-replacement/verifyManifest.mjs <version> <directory> <output.tsv>'
    );
    const expectedManifestSha256 = process.env.REPLACEMENT_MANIFEST_SHA256 || '';
    const approvedSourceCommit = process.env.REPLACEMENT_SOURCE_COMMIT || '';
    const requested = expectedManifestSha256 || approvedSourceCommit;
    const manifestBytes = requested
      ? fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), `${version}.json`))
      : undefined;
    const desiredAssets = requested
      ? fs
          .readdirSync(directory, { withFileTypes: true })
          .filter((entry) => entry.isFile() && installerExtensions.has(path.extname(entry.name)))
          .map((entry) => ({
            name: entry.name,
            sha256: crypto
              .createHash('sha256')
              .update(fs.readFileSync(path.join(directory, entry.name)))
              .digest('hex'),
          }))
      : [];
    const objects = verifyReviewedOssReplacement({
      manifestBytes,
      expectedManifestSha256,
      version,
      eventName: process.env.REPLACEMENT_EVENT_NAME,
      approvedSourceCommit,
      workflowSourceCommit: process.env.WORKFLOW_SOURCE_COMMIT,
      releaseSourceCommit: process.env.RELEASE_SOURCE_COMMIT,
      desiredAssets,
    });
    fs.writeFileSync(
      output,
      objects
        .map(
          (object) =>
            [
              object.name,
              object.sha256,
              object.size,
              object.crc64ecma,
              object.cacheControl,
              object.contentType,
              object.contentDisposition,
            ].join('\t') + '\n'
        )
        .join('')
    );
    console.log(`Verified ${objects.length} historical immutable objects for ${version}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

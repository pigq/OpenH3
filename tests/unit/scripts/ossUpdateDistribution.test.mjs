import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';
import yaml from 'js-yaml';
import { afterEach, describe, expect, it } from 'vitest';

const bash = process.env.BASH_EXE ?? (process.platform === 'win32' ? undefined : 'bash');
const roots = new Set();
const shellPath = (value) =>
  value.replaceAll('\\', '/').replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`);
const workflow = yaml.load(fs.readFileSync('.github/workflows/release-distribute.yml', 'utf8'));
const publishStep = workflow.jobs['distribute-oss'].steps.find((step) => step.name.startsWith('Upload verified'));
const releaseWorkflow = yaml.load(fs.readFileSync('.github/workflows/build-and-release.yml', 'utf8'));
const signingRequired = (expression, value, ref = 'refs/tags/v3.1.4', replacementInputs = {}) =>
  runInNewContext(expression.replace(/^\s*\$\{\{|\}\}\s*$/g, ''), {
    github: { ref },
    vars: { OPENH3_REQUIRE_WINDOWS_SIGNING: value },
    inputs: replacementInputs,
    startsWith: (text, prefix) => text.startsWith(prefix),
  });
const powershell = process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
const hasPowerShell =
  process.platform === 'win32' && spawnSync(powershell, ['-NoProfile', '-Command', 'exit 0']).status === 0;
const verificationFixture = (script, setup = '') => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openh3-windows-release-policy-'));
  roots.add(root);
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.copyFileSync(
    'scripts/verify-windows-release-signatures.ps1',
    path.join(root, 'scripts/verify-windows-release-signatures.ps1')
  );
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: '3.1.4' }));
  const file = path.join(root, 'verify.ps1');
  fs.writeFileSync(file, "$ErrorActionPreference = 'Stop'\n" + setup + '\n' + script);
  // A PowerShell 7 parent can otherwise make Windows PowerShell load incompatible modules.
  const environment = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'psmodulepath')
  );
  return {
    root,
    run: (required = '0') =>
      spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-File', file], {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...environment,
          REQUIRE_WINDOWS_SIGNING: required,
          SIGNER_THUMBPRINT: '0'.repeat(40),
          GITHUB_OUTPUT: path.join(root, 'outputs.txt'),
          GITHUB_REPOSITORY: 'pigq/OpenH3',
          TAG: 'v3.1.4',
        },
      }),
  };
};

describe('explicit Windows release signing policy', () => {
  it('rejects a same-version index that removes a published target before the upload loop', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openh3-oss-index-coverage-'));
    roots.add(root);
    fs.mkdirSync(path.join(root, 'dist'));
    fs.mkdirSync(path.join(root, '.github/release-replacement'), { recursive: true });
    fs.copyFileSync(
      '.github/release-replacement/assetNames.mjs',
      path.join(root, '.github/release-replacement/assetNames.mjs')
    );
    const current = path.join(root, 'current.json');
    const index = (name) => ({ schemaVersion: 1, release: { version: '3.0.8' }, assets: [{ name }] });
    fs.writeFileSync(current, JSON.stringify(index('OpenH3-3.0.8-win-x64.exe')));
    fs.writeFileSync(path.join(root, 'dist/releases.json'), JSON.stringify(index('OpenH3-3.0.8-linux-x64.deb')));
    const guard = publishStep.run.match(/<<'NODE'\n([\s\S]*?)\nNODE/)[1];
    const args = publishStep.run.includes('node --input-type=module') ? ['--input-type=module'] : [];
    const result = spawnSync(process.execPath, [...args, '-', current, '3.0.8'], {
      cwd: root,
      input: guard,
      encoding: 'utf8',
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/missing.*win\/x64/i);
    expect(publishStep.run.indexOf("<<'NODE'")).toBeLessThan(publishStep.run.indexOf('ossutil cp'));
  });
  it('verifies reviewed replacement inputs before obtaining OSS write credentials', () => {
    const job = workflow.jobs['distribute-oss'];
    const download = job.steps.find((step) => step.name === 'Download and validate release assets');
    expect(workflow.on.workflow_dispatch.inputs.replacement_manifest_sha256.required).toBe(false);
    expect(workflow.on.workflow_dispatch.inputs.replacement_source_commit.required).toBe(false);
    expect(download.env.REPLACEMENT_EVENT_NAME).toBe('${{ github.event_name }}');
    expect(download.env.WORKFLOW_SOURCE_COMMIT).toBe('${{ github.sha }}');
    expect(download.run).toContain('.github/release-replacement/verifyManifest.mjs');
    expect(download.run).toContain('git/ref/tags/$TAG');
    expect(download.run).toContain('node .github/release-replacement/assetNames.mjs dist "$VERSION"');
    expect(job.steps.indexOf(download)).toBeLessThan(job.steps.findIndex((step) => step.id === 'aliyun'));
    expect(job.steps.find((step) => step.id === 'aliyun').with['role-session-expiration']).toBe(3600);
    expect(publishStep.run).toContain('--parallel 12');
  });
  it.each([
    [undefined, true],
    ['', true],
    ['true', true],
    ['false', false],
    ['invalid', true],
  ])('keeps signing required unless the repository explicitly opts out: %s', (value, required) => {
    const buildPolicy = releaseWorkflow.jobs['build-pipeline'].with.require_windows_signing;
    expect(signingRequired(buildPolicy, value)).toBe(required);
    for (const step of [
      releaseWorkflow.jobs['verify-release-windows'].steps.find((item) => item.run),
      workflow.jobs['verify-oss-windows-signatures'].steps.find((item) => item.id === 'verify'),
    ]) {
      expect(signingRequired(step.env.REQUIRE_WINDOWS_SIGNING, value)).toBe(required ? '1' : '0');
    }
    expect(signingRequired(buildPolicy, value, 'refs/heads/dev')).toBe(false);
  });

  it('retains installer presence and exact OSS byte checks when signing is explicitly disabled', () => {
    const verify = workflow.jobs['verify-oss-windows-signatures'];
    expect(workflow.jobs['distribute-oss'].needs).toBe('verify-oss-windows-signatures');
    expect(verify.if).not.toContain('OPENH3_REQUIRE_WINDOWS_SIGNING');
    const script = verify.steps.find((item) => item.id === 'verify').run;
    expect(script).toContain('Windows release assets changed during verification.');
    expect(script).toContain("if ($env:REQUIRE_WINDOWS_SIGNING -ne '0')");
    expect(script.indexOf("'sha256<<EOF'")).toBeGreaterThan(
      script.indexOf('Unsigned Windows release explicitly enabled')
    );
    expect(script).toContain('Get-FileHash -Algorithm SHA256');
    const download = workflow.jobs['distribute-oss'].steps.find(
      (step) => step.name === 'Download and validate release assets'
    );
    expect(download.run).toContain('VERIFIED_WINDOWS_SHA256');
    expect(download.run).toContain('sha256sum');
    expect(download.run).toContain('Windows assets do not match the verified release files.');
    const clean = releaseWorkflow.jobs['verify-release-windows'];
    expect(clean.if).not.toContain('OPENH3_REQUIRE_WINDOWS_SIGNING');
    expect(clean.steps.find((step) => step.run).run).toContain('Missing installer');
  });

  it.each([
    { replacement_manifest_sha256: 'a'.repeat(64) },
    { replacement_source_commit: 'b'.repeat(40) },
    { replacement_manifest_sha256: 'invalid' },
    { replacement_source_commit: 'invalid' },
  ])('forces signatures for replacement input despite the legacy unsigned setting: %j', (inputs) => {
    const step = workflow.jobs['verify-oss-windows-signatures'].steps.find((item) => item.id === 'verify');
    expect(signingRequired(step.env.REQUIRE_WINDOWS_SIGNING, 'false', 'refs/tags/v3.1.7', inputs)).toBe('1');
  });

  it.skipIf(!hasPowerShell)('rejects an unsigned replacement before recording its digest', () => {
    const step = workflow.jobs['verify-oss-windows-signatures'].steps.find((item) => item.id === 'verify');
    const digest = crypto.createHash('sha256').update('unsigned fixture').digest('hex');
    const name = `OpenH3-3.1.4-win-x64-fixed-${digest.slice(0, 12)}.exe`;
    const f = verificationFixture(
      step.run,
      `
function gh {
  $global:LASTEXITCODE = 0
  if ($args[1] -eq 'view') { return '{"assets":[{"name":"${name}"}]}' }
  New-Item -ItemType Directory -Path dist -Force | Out-Null
  [IO.File]::WriteAllText((Join-Path (Get-Location) 'dist/${name}'), 'unsigned fixture')
}
`
    );
    const required = signingRequired(step.env.REQUIRE_WINDOWS_SIGNING, 'false', 'refs/tags/v3.1.7', {
      replacement_manifest_sha256: 'invalid-is-still-a-replacement-request',
    });
    const rejected = f.run(required);
    expect(rejected.status).not.toBe(0);
    expect(rejected.stderr).toContain('requires a valid embedded Authenticode signature');
    expect(fs.existsSync(path.join(f.root, 'outputs.txt'))).toBe(false);
  });

  it.skipIf(!hasPowerShell)('checks both installer architectures even for the explicit unsigned release', () => {
    const step = releaseWorkflow.jobs['verify-release-windows'].steps.find((item) => item.run);
    const f = verificationFixture(step.run);
    for (const arch of ['x64', 'arm64']) {
      const directory = path.join(f.root, 'windows-release', 'windows-build-' + arch);
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, `OpenH3-3.1.4-win-${arch}.exe`), 'unsigned fixture');
    }
    const unsigned = f.run('0');
    expect(unsigned.status, unsigned.stderr).toBe(0);
    const signed = f.run('1');
    expect(signed.status).not.toBe(0);
    expect(signed.stderr).toContain('requires a valid embedded Authenticode signature');
    fs.rmSync(path.join(f.root, 'windows-release/windows-build-arm64/OpenH3-3.1.4-win-arm64.exe'));
    const missing = f.run('0');
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain('Missing installer');
  });

  it.skipIf(!hasPowerShell)(
    'records exact unsigned asset hashes for OSS while signed mode rejects unsigned files',
    () => {
      const step = workflow.jobs['verify-oss-windows-signatures'].steps.find((item) => item.id === 'verify');
      const f = verificationFixture(
        step.run,
        `
function gh {
  $global:LASTEXITCODE = 0
  if ($args[1] -eq 'view') { return '{"assets":[{"name":"OpenH3-3.1.4-win-x64.exe"}]}' }
  New-Item -ItemType Directory -Path dist -Force | Out-Null
  [IO.File]::WriteAllText((Join-Path (Get-Location) 'dist/OpenH3-3.1.4-win-x64.exe'), 'unsigned fixture')
}
`
      );
      const unsigned = f.run('0');
      expect(unsigned.status, unsigned.stderr).toBe(0);
      const output = fs.readFileSync(
        path.join(f.root, 'outputs.txt'),
        process.platform === 'win32' ? 'utf16le' : 'utf8'
      );
      expect(output).toMatch(/[a-f0-9]{64}  dist\/OpenH3-3\.1\.4-win-x64\.exe/);
      fs.rmSync(path.join(f.root, 'outputs.txt'));
      const signed = f.run('1');
      expect(signed.status).not.toBe(0);
      expect(signed.stderr).toContain('requires a valid embedded Authenticode signature');
      expect(fs.existsSync(path.join(f.root, 'outputs.txt'))).toBe(false);
    }
  );
});

const fixture = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openh3-oss-publish-'));
  roots.add(root);
  for (const name of ['dist', 'bin', 'remote', 'temp']) fs.mkdirSync(path.join(root, name));
  fs.writeFileSync(path.join(root, 'temp/oss-preserved-objects.tsv'), '');
  const artifact = 'OpenH3-3.0.8-win-x64.exe';
  const bytes = Buffer.from('same verified release bytes');
  fs.writeFileSync(path.join(root, 'dist', artifact), bytes);
  fs.writeFileSync(path.join(root, 'dist', `${artifact}.blockmap`), 'test blockmap');
  fs.writeFileSync(path.join(root, 'dist', 'latest.yml'), 'version: 3.0.8\n');
  fs.writeFileSync(path.join(root, 'dist', 'release-api.json'), '{}');
  fs.writeFileSync(
    path.join(root, 'dist', 'releases.json'),
    JSON.stringify({ schemaVersion: 1, release: { version: '3.0.8' }, assets: [{ name: artifact }] })
  );
  fs.mkdirSync(path.join(root, '.github/release-replacement'), { recursive: true });
  fs.copyFileSync(
    '.github/release-replacement/assetNames.mjs',
    path.join(root, '.github/release-replacement/assetNames.mjs')
  );
  fs.writeFileSync(path.join(root, 'publish.sh'), publishStep.run);
  fs.writeFileSync(
    path.join(root, 'bin', 'ossutil'),
    `#!/usr/bin/env bash
set -euo pipefail
cmd="$1"; shift
if [[ "$cmd" == ls ]]; then
  prefix="\${1#oss://bohuauhd/}"
  if [[ -d "$MOCK_ROOT/remote/$prefix" ]]; then
    find "$MOCK_ROOT/remote/$prefix" -type f ! -name '*.digest' ! -name '*.headers' | while IFS= read -r file; do
      printf 'oss://bohuauhd/%s\\n' "\${file#"$MOCK_ROOT/remote/"}"
    done
  fi
  exit 0
fi
source=""; destination="\${1#oss://bohuauhd/}"
if [[ "$cmd" == cp ]]; then source="$1"; destination="\${2#oss://bohuauhd/}"; shift; fi
[[ "$cmd" == cp || "$cmd" == set-props ]]
shift
digest=""; force=false; content_type=""; disposition=""; cache=""; directive=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --parallel) [[ "$2" =~ ^[1-9][0-9]*$ ]]; shift 2 ;;
    --metadata) digest="\${2#sha256=}"; shift 2 ;;
    --content-type) content_type="$2"; shift 2 ;;
    --content-disposition) disposition="$2"; shift 2 ;;
    --cache-control) cache="$2"; shift 2 ;;
    --metadata-directive) directive="$2"; shift 2 ;;
    --force) force=true; shift ;;
    *) echo "Unsupported ossutil v2 option: $1" >&2; exit 2 ;;
  esac
done
[[ "$destination" != "\${MOCK_FAIL_OBJECT:-}" ]] || exit 7
target="$MOCK_ROOT/remote/$destination"
if [[ "$cmd" == set-props ]]; then
  [[ -f "$target" && "$force" == true ]] || exit 9
  [[ "$destination" != "\${MOCK_FAIL_METADATA_OBJECT:-}" ]] || exit 10
  if [[ "$directive" != update ]]; then : > "$target.headers"; fi
  touch "$target.headers"
  awk 'tolower($0) !~ /^content-type:|^content-disposition:/' "$target.headers" > "$target.headers.tmp"
  mv "$target.headers.tmp" "$target.headers"
  printf 'Content-Type: %s\\nContent-Disposition: %s\\n' "$content_type" "$disposition" >> "$target.headers"
  if [[ "$destination" == "\${MOCK_CORRUPT_METADATA_OBJECT:-}" ]]; then printf X | dd of="$target" bs=1 count=1 conv=notrunc status=none; fi
  if [[ "$destination" == "\${MOCK_CHANGE_CACHE_OBJECT:-}" ]]; then
    sed 's/^Cache-Control:.*/Cache-Control: no-store/' "$target.headers" > "$target.headers.tmp"
    mv "$target.headers.tmp" "$target.headers"
  fi
  printf '%s\\n' "$destination" >> "$MOCK_ROOT/metadata.log"
  exit 0
fi
if [[ -f "$target" && "$force" != true ]]; then exit 8; fi
mkdir -p "$(dirname "$target")"
cp "$source" "$target"
printf 'Content-Type: %s\\nContent-Disposition: %s\\nCache-Control: %s\\n' "$content_type" "$disposition" "$cache" > "$target.headers"
if [[ "$destination" == "\${MOCK_MISSING_DISPOSITION_OBJECT:-}" ]]; then
  sed '/^Content-Disposition:/d' "$target.headers" > "$target.headers.tmp"
  mv "$target.headers.tmp" "$target.headers"
fi
[[ -z "$digest" ]] || printf '%s' "$digest" > "$target.digest"
printf '%s\\n' "$destination" >> "$MOCK_ROOT/uploads.log"
`
  );
  fs.writeFileSync(
    path.join(root, 'bin', 'curl'),
    `#!/usr/bin/env bash
set -euo pipefail
url="\${!#}"
key="\${url#https://openh3-download.bohuauhd.top/}"
target="$MOCK_ROOT/remote/$key"
if [[ " $* " == *" --head "* ]]; then
  [[ -f "$target.digest" ]] || exit 22
  printf 'x-oss-meta-sha256: %s\\r\\n' "$(cat "$target.digest")"
  printf 'Content-Length: %s\\r\\n' "$(wc -c < "$target" | tr -d '[:space:]')"
  printf 'x-oss-hash-crc64ecma: %s\\r\\n' "$(cksum < "$target" | awk '{print $1}')"
  if [[ -f "$target.headers" ]]; then cat "$target.headers"; fi
  exit 0
fi
output=""
while [[ $# -gt 0 ]]; do
  if [[ "$1" == --output ]]; then output="$2"; shift 2; else shift; fi
done
if [[ -f "$target" ]]; then cp "$target" "$output"; printf 200; else printf 404; fi
`
  );
  if (process.platform !== 'win32') {
    for (const name of ['ossutil', 'curl']) fs.chmodSync(path.join(root, 'bin', name), 0o755);
  }
  const run = (extra = {}) =>
    spawnSync(
      bash,
      [
        '--noprofile',
        '--norc',
        '-c',
        'export PATH="$MOCK_ROOT/bin:${BASH%/*}:$PATH"; exec "$BASH" "$MOCK_ROOT/publish.sh"',
      ],
      {
        cwd: root,
        encoding: 'utf8',
        timeout: 30_000,
        env: {
          ...process.env,
          MOCK_ROOT: shellPath(root),
          RUNNER_TEMP: shellPath(path.join(root, 'temp')),
          OSS_STABLE_PREFIX: 'updates/stable',
          OSS_BUCKET_NAME: 'bohuauhd',
          OSS_ENDPOINT: 'https://oss-cn-shenzhen.aliyuncs.com',
          OSS_PUBLIC_BASE: 'https://openh3-download.bohuauhd.top',
          VERSION: '3.0.8',
          ...extra,
        },
      }
    );
  return {
    root,
    artifact,
    bytes,
    run,
    preserveOriginal: () => {
      const original = path.join(root, 'remote/updates/stable/3.0.8', artifact);
      const crc = spawnSync(bash, ['--noprofile', '--norc', '-c', 'cksum < "$1"', 'fixture', shellPath(original)], {
        encoding: 'utf8',
      });
      expect(crc.status, crc.stderr).toBe(0);
      const digest = crypto.createHash('sha256').update(bytes).digest('hex');
      fs.writeFileSync(
        path.join(root, 'temp/oss-preserved-objects.tsv'),
        [
          artifact,
          digest,
          bytes.length,
          crc.stdout.trim().split(/\s+/)[0],
          'public, max-age=31536000, immutable',
          'application/vnd.microsoft.portable-executable',
          `attachment; filename="${artifact}"`,
        ].join('\t') + '\n'
      );
      const nextBytes = Buffer.from('different verified replacement bytes');
      const nextDigest = crypto.createHash('sha256').update(nextBytes).digest('hex');
      const next = artifact.replace('.exe', `-fixed-${nextDigest.slice(0, 12)}.exe`);
      fs.writeFileSync(
        path.join(root, 'dist/releases.json'),
        JSON.stringify({ schemaVersion: 1, release: { version: '3.0.8' }, assets: [{ name: next }] })
      );
      fs.renameSync(path.join(root, 'dist', artifact), path.join(root, 'dist', next));
      fs.writeFileSync(path.join(root, 'dist', next), nextBytes);
      fs.renameSync(path.join(root, 'dist', `${artifact}.blockmap`), path.join(root, 'dist', `${next}.blockmap`));
      // The historical map is independently preserved only when explicitly listed.
      fs.rmSync(path.join(root, 'remote/updates/stable/3.0.8', `${artifact}.blockmap`));
      return { original, next };
    },
    properties: (name) => fs.readFileSync(path.join(root, 'remote/updates/stable/3.0.8', `${name}.headers`), 'utf8'),
    metadataUpdates: () =>
      fs.existsSync(path.join(root, 'metadata.log'))
        ? fs.readFileSync(path.join(root, 'metadata.log'), 'utf8').trim().split('\n')
        : [],
    uploads: () =>
      fs.existsSync(path.join(root, 'uploads.log'))
        ? fs.readFileSync(path.join(root, 'uploads.log'), 'utf8').trim().split('\n')
        : [],
  };
};

afterEach(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  roots.clear();
});

describe.skipIf(!bash)('OSS publication using isolated local command fixtures', () => {
  it('blocks a same-version Linux-only redistribution before uploading any files over the published Windows target', () => {
    const f = fixture();
    expect(f.run().status).toBe(0);
    const before = f.uploads().length;
    for (const name of [f.artifact, `${f.artifact}.blockmap`, 'latest.yml']) fs.rmSync(path.join(f.root, 'dist', name));
    const linux = 'OpenH3-3.0.8-linux-x64.deb';
    fs.writeFileSync(path.join(f.root, 'dist', linux), 'linux replacement');
    fs.writeFileSync(path.join(f.root, 'dist/latest-linux.yml'), 'version: 3.0.8\n');
    fs.writeFileSync(
      path.join(f.root, 'dist/releases.json'),
      JSON.stringify({ schemaVersion: 1, release: { version: '3.0.8' }, assets: [{ name: linux }] })
    );
    const result = f.run();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/missing.*win\/x64/i);
    expect(f.uploads().slice(before)).toEqual([]);
    expect(f.metadataUpdates()).toEqual([]);
  });
  it('preserves only approved historical bytes and properties while uploading a unique replacement', () => {
    const f = fixture();
    expect(f.run().status).toBe(0);
    const { original, next } = f.preserveOriginal();
    const before = {
      bytes: fs.readFileSync(original),
      headers: fs.readFileSync(`${original}.headers`),
      digest: fs.readFileSync(`${original}.digest`),
      uploads: f.uploads().length,
    };
    const result = f.run();
    expect(result.status, result.stderr).toBe(0);
    expect(fs.readFileSync(original)).toEqual(before.bytes);
    expect(fs.readFileSync(`${original}.headers`)).toEqual(before.headers);
    expect(fs.readFileSync(`${original}.digest`)).toEqual(before.digest);
    expect(f.metadataUpdates()).toEqual([]);
    expect(f.uploads().slice(before.uploads).sort()).toEqual(
      [
        `updates/stable/3.0.8/${next}`,
        `updates/stable/3.0.8/${next}.blockmap`,
        'updates/stable/latest.yml',
        'updates/stable/releases.json',
      ].sort()
    );
    expect(f.uploads().slice(-2)).toEqual(['updates/stable/latest.yml', 'updates/stable/releases.json']);
  });

  it.each(['bytes', 'digest', 'cache policy', 'attachment', 'content type', 'missing object', 'unknown object'])(
    'blocks pointer publication when preserved historical %s differ',
    (problem) => {
      const f = fixture();
      expect(f.run().status).toBe(0);
      const { original } = f.preserveOriginal();
      if (problem === 'bytes') fs.writeFileSync(original, Buffer.alloc(f.bytes.length, 'X'));
      if (problem === 'digest') fs.writeFileSync(`${original}.digest`, 'f'.repeat(64));
      if (problem === 'cache policy') fs.appendFileSync(`${original}.headers`, '\nCache-Control: no-store\n');
      if (problem === 'attachment')
        fs.appendFileSync(`${original}.headers`, '\nContent-Disposition: attachment; filename="other.exe"\n');
      if (problem === 'content type') fs.appendFileSync(`${original}.headers`, '\nContent-Type: text/plain\n');
      if (problem === 'missing object') fs.rmSync(original);
      if (problem === 'unknown object') fs.writeFileSync(path.join(path.dirname(original), 'unknown.exe'), 'unknown');
      const before = f.uploads().length;
      expect(f.run().status).not.toBe(0);
      expect(f.uploads().slice(before)).toEqual([]);
      expect(f.metadataUpdates()).toEqual([]);
    }
  );

  it('sets explicit download types and attachment filenames for immutable assets', () => {
    const f = fixture();
    const types = {
      [f.artifact]: 'application/vnd.microsoft.portable-executable',
      [`${f.artifact}.blockmap`]: 'application/octet-stream',
      'OpenH3.msi': 'application/x-msi',
      'OpenH3.dmg': 'application/x-apple-diskimage',
      'OpenH3.zip': 'application/zip',
      'OpenH3.deb': 'application/vnd.debian.binary-package',
      'OpenH3.rpm': 'application/x-rpm',
    };
    for (const name of Object.keys(types)) fs.writeFileSync(path.join(f.root, 'dist', name), f.bytes);
    expect(f.run().status).toBe(0);
    for (const [name, type] of Object.entries(types)) {
      expect(f.properties(name)).toContain(`Content-Type: ${type}\n`);
      expect(f.properties(name)).toContain(`Content-Disposition: attachment; filename="${name}"\n`);
    }
  });

  it('repairs existing download headers without uploading bytes or replacing other metadata', () => {
    const f = fixture();
    expect(f.run().status).toBe(0);
    const target = path.join(f.root, 'remote/updates/stable/3.0.8', f.artifact);
    const original = fs.readFileSync(target);
    const digest = fs.readFileSync(`${target}.digest`, 'utf8');
    fs.writeFileSync(
      `${target}.headers`,
      'Content-Type: text/plain\nCache-Control: public, max-age=1234\nX-Oss-Meta-Custom: preserved\n'
    );
    const before = f.uploads().length;
    const result = f.run();
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(f.uploads().slice(before)).toEqual(['updates/stable/latest.yml', 'updates/stable/releases.json']);
    expect(f.metadataUpdates()).toEqual([`updates/stable/3.0.8/${f.artifact}`]);
    expect(fs.readFileSync(target)).toEqual(original);
    expect(fs.readFileSync(`${target}.digest`, 'utf8')).toBe(digest);
    expect(f.properties(f.artifact)).toContain('Cache-Control: public, max-age=1234\n');
    expect(f.properties(f.artifact)).toContain('X-Oss-Meta-Custom: preserved\n');
    expect(f.properties(f.artifact)).toContain(`Content-Disposition: attachment; filename="${f.artifact}"\n`);
  });

  it.each(['failure', 'changed bytes', 'changed cache policy'])(
    'does not publish stable metadata after a metadata repair has %s',
    (problem) => {
      const f = fixture();
      expect(f.run().status).toBe(0);
      const key = `updates/stable/3.0.8/${f.artifact}`;
      fs.writeFileSync(
        path.join(f.root, 'remote', `${key}.headers`),
        'Content-Type: text/plain\nCache-Control: immutable\n'
      );
      const before = f.uploads().length;
      const extra =
        problem === 'failure'
          ? { MOCK_FAIL_METADATA_OBJECT: key }
          : problem === 'changed bytes'
            ? { MOCK_CORRUPT_METADATA_OBJECT: key }
            : { MOCK_CHANGE_CACHE_OBJECT: key };
      expect(f.run(extra).status).not.toBe(0);
      expect(f.uploads().slice(before)).toEqual([]);
    }
  );

  it('refuses to publish stable metadata when an uploaded object does not serve its download headers', () => {
    const f = fixture();
    expect(f.run({ MOCK_MISSING_DISPOSITION_OBJECT: `updates/stable/3.0.8/${f.artifact}` }).status).not.toBe(0);
    expect(f.uploads()).not.toContain('updates/stable/latest.yml');
    expect(f.uploads()).not.toContain('updates/stable/releases.json');
  });

  it('publishes metadata only after all immutable assets and supports exact-match reruns', () => {
    const f = fixture();
    const result = f.run();
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(f.uploads().slice(-2)).toEqual(['updates/stable/latest.yml', 'updates/stable/releases.json']);
    expect(
      f
        .uploads()
        .slice(0, -2)
        .every((key) => key.startsWith('updates/stable/3.0.8/'))
    ).toBe(true);
    const before = f.uploads().length;
    expect(f.run().status).toBe(0);
    expect(f.uploads().slice(before)).toEqual(['updates/stable/latest.yml', 'updates/stable/releases.json']);
    expect(f.metadataUpdates()).toEqual([]);
  });

  it.each(['unexpected object', 'digest mismatch'])('rejects an immutable prefix containing %s', (problem) => {
    const f = fixture();
    const directory = path.join(f.root, 'remote/updates/stable/3.0.8');
    fs.mkdirSync(directory, { recursive: true });
    const name = problem === 'unexpected object' ? 'unexpected.exe' : f.artifact;
    fs.writeFileSync(path.join(directory, name), f.bytes);
    fs.writeFileSync(path.join(directory, `${name}.digest`), 'bad digest');
    expect(f.run().status).not.toBe(0);
    expect(f.uploads()).toEqual([]);
  });

  it('never publishes mutable metadata after an immutable upload fails', () => {
    const f = fixture();
    expect(f.run({ MOCK_FAIL_OBJECT: `updates/stable/3.0.8/${f.artifact}` }).status).not.toBe(0);
    expect(f.uploads().some((key) => key === 'updates/stable/releases.json' || key.endsWith('/latest.yml'))).toBe(
      false
    );
  });

  it('refuses to move the stable pointer to an older version during manual redistribution', () => {
    const f = fixture();
    const directory = path.join(f.root, 'remote/updates/stable');
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'releases.json'), JSON.stringify({ release: { version: '3.0.9' } }));
    expect(f.run().status).not.toBe(0);
    expect(f.uploads()).toEqual([]);
  });
});

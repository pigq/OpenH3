import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as childProcess from 'node:child_process';
import {
  buildH3AccelerationEnv,
  buildH3AccelerationInstallPlan,
  ensureH3AccelerationLauncher,
  H3AccelerationInstaller,
  installH3AccelerationDependencies,
  prepareH3Acceleration,
  resolveH3Acceleration,
} from '@/process/services/runtime/h3Acceleration';
import { createHash } from 'node:crypto';

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: vi.fn(),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

function root(prefix: string): string {
  const value = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(value, 'triton'), { recursive: true });
  fs.mkdirSync(path.join(value, 'include'), { recursive: true });
  fs.writeFileSync(path.join(value, 'include', 'Python.h'), '');
  return value;
}

describe('H3 acceleration environment detection', () => {
  it('falls back to dense when no acceleration root is configured', () =>
    expect(resolveH3Acceleration({ env: {} }).reason).toBe('ACCEL_ROOT_NOT_CONFIGURED'));
  it('enables automatic acceleration when dependencies exist', () =>
    expect(resolveH3Acceleration({ root: root('h3-auto-'), env: {} })).toMatchObject({
      backend: 'sla',
      available: true,
    }));
  it('accepts an explicitly selected external root without hardcoded machine paths', () =>
    expect(resolveH3Acceleration({ mode: 'sla', root: root('h3-accel-'), env: {} })).toMatchObject({
      backend: 'sla',
      available: true,
    }));
  it('injects only the configured root', () => {
    const value = root('h3-accel-env-');
    const env = buildH3AccelerationEnv({ mode: 'sla', root: value, env: { PYTHONPATH: 'existing' } });
    expect(env.PYTHONPATH?.split(path.delimiter)).toEqual([value, 'existing']);
    expect(env.AIONUI_H3_ACCEL_BACKEND).toBe('sla');
  });
  it('honors dense mode', () =>
    expect(resolveH3Acceleration({ root: root('h3-accel-dense-'), mode: 'dense', env: {} })).toMatchObject({
      backend: 'dense',
      reason: 'FORCED_DENSE',
    }));

  it('selects a matching Windows Triton plan for Python 3.13 and PyTorch 2.13', () => {
    const plan = buildH3AccelerationInstallPlan({
      platform: 'win32',
      pythonVersion: '3.13.14',
      torchVersion: '2.13.0+cu130',
      cudaVersion: '13.0',
      gpuName: 'NVIDIA GeForce RTX 5080',
      gpuCapability: [12, 0],
      targetRoot: 'D:/AionUi/h3-accel',
    });
    expect(plan).toMatchObject({
      supported: true,
      tritonVersion: '3.7.1.post27',
      needsPythonDevFiles: true,
      dryRun: true,
    });
  });

  it('rejects an unsupported CPU or old Blackwell CUDA environment without throwing', () => {
    const plan = buildH3AccelerationInstallPlan({
      platform: 'win32',
      pythonVersion: '3.12.7',
      torchVersion: '2.12.0',
      cudaVersion: '12.4',
      gpuName: 'NVIDIA GeForce RTX 5080',
      gpuCapability: [12, 0],
      targetRoot: 'D:/AionUi/h3-accel',
    });
    expect(plan.supported).toBe(false);
    expect(plan.reasons).toEqual(
      expect.arrayContaining(['PYTHON_VERSION_UNSUPPORTED', 'PYTORCH_VERSION_UNSUPPORTED', 'BLACKWELL_CUDA_TOO_OLD'])
    );
  });

  it('supports an opt-in dry-run without invoking pip', async () => {
    let invoked = false;
    const result = await new H3AccelerationInstaller({
      execute: async () => {
        invoked = true;
      },
    }).install({
      platform: 'win32',
      pythonVersion: '3.13.14',
      torchVersion: '2.13.0+cu130',
      cudaVersion: '13.0',
      gpuName: 'NVIDIA GeForce RTX 5080',
      gpuCapability: [12, 0],
      targetRoot: path.join(os.tmpdir(), 'h3-dry-run'),
      pythonExecutable: 'python',
      dryRun: true,
    });
    expect(result).toMatchObject({ dryRun: true, installed: false, supported: true });
    expect(invoked).toBe(false);
  });

  it('creates an external launcher for embedded Python isolation mode', () => {
    const value = root('h3-launcher-');
    const launcher = ensureH3AccelerationLauncher(value, 'D:/ComfyUI_windows_portable', value);
    const source = fs.readFileSync(launcher, 'utf8');
    expect(source).toContain('runpy.run_path');
    expect(source).toContain("runtime_root, 'ComfyUI'");
    expect(source).toContain('python_dev_root');
  });

  it('installs into the external target and records a marker without touching the main runtime', async () => {
    const target = fs.mkdtempSync(path.join(os.tmpdir(), 'h3-install-'));
    let args: string[] = [];
    const result = await new H3AccelerationInstaller({
      execute: async (_python, received) => {
        args = received;
      },
    }).install({
      platform: 'win32',
      pythonVersion: '3.13.14',
      torchVersion: '2.13.0+cu130',
      cudaVersion: '13.0',
      gpuName: 'NVIDIA GeForce RTX 5080',
      gpuCapability: [12, 0],
      targetRoot: target,
      pythonExecutable: 'portable-python',
    });
    expect(result.installed).toBe(true);
    expect(args).toContain(target);
    expect(fs.existsSync(path.join(target, '.h3-acceleration.json'))).toBe(true);
  });

  it('downloads pinned Triton and official Python development files before offline installation', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'h3-deps-'));
    const wheelData = Buffer.from('wheel');
    const pythonData = Buffer.from('python-dev');
    const wheelHash = createHash('sha256').update(wheelData).digest('hex');
    const pythonHash = createHash('sha512').update(pythonData).digest('base64');
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('pypi.org/pypi/'))
        return Response.json({
          releases: {
            '3.7.1.post27': [
              {
                filename: 'triton_windows-3.7.1.post27-cp313-cp313-win_amd64.whl',
                url: 'https://files.pythonhosted.org/triton.whl',
                packagetype: 'bdist_wheel',
                size: wheelData.length,
                digests: { sha256: wheelHash },
              },
            ],
          },
        });
      if (url.includes('triton.whl'))
        return new Response(init?.method === 'HEAD' ? null : wheelData, {
          headers: { 'content-length': String(wheelData.length) },
        });
      if (url.includes('registration5'))
        return Response.json({
          packageContent: 'https://api.nuget.org/v3-flatcontainer/python/3.13.14/python.3.13.14.nupkg',
          catalogEntry: 'https://api.nuget.org/v3/catalog0/python.json',
        });
      if (url.includes('nuget.org/v3/catalog0/'))
        return Response.json({
          id: 'python',
          version: '3.13.14',
          packageSize: pythonData.length,
          packageHash: pythonHash,
          packageHashAlgorithm: 'SHA512',
        });
      return new Response(pythonData, { headers: { 'content-length': String(pythonData.length) } });
    }) as typeof fetch;
    const executed: string[][] = [];
    const result = await installH3AccelerationDependencies({
      platform: 'win32',
      pythonVersion: '3.13.14',
      torchVersion: '2.13.0',
      cudaVersion: '13.0',
      gpuName: 'NVIDIA RTX 5080',
      gpuCapability: [12, 0],
      targetRoot: path.join(rootDir, 'installed'),
      downloadRoot: path.join(rootDir, 'downloads'),
      pythonExecutable: 'python',
      fetchImpl,
      execute: async (_python, args) => {
        executed.push(args);
      },
    });
    expect(result).toMatchObject({ installed: true, backend: 'sla' });
    expect(executed).toHaveLength(3);
    expect(executed[1]).toContain('--upgrade');
    expect(fs.existsSync(path.join(rootDir, 'installed', '.h3-acceleration.json'))).toBe(true);
  });
});

it('honors a failed dependency setup even when partially installed files exist', () => {
  const directory = root('h3-partial-');
  try {
    fs.writeFileSync(path.join(directory, '.h3-acceleration-fallback.json'), '{}');
    expect(resolveH3Acceleration({ root: directory, env: {} })).toMatchObject({
      backend: 'dense',
      available: false,
      reason: 'ACCELERATION_INSTALL_FAILED',
    });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function dependencyFixture(version = '3.13.14', change?: (xml: string) => string) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'h3-recovery-'));
  const wheel = Buffer.from('verified wheel');
  const python = Buffer.from('verified Python development archive');
  const packageUrl = `https://api.nuget.org/v3-flatcontainer/python/${version}/python.${version}.nupkg`;
  const xml = `<entry xmlns="http://www.w3.org/2005/Atom" xmlns:d="http://schemas.microsoft.com/ado/2007/08/dataservices" xmlns:m="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata"><content type="application/zip" src="https://www.nuget.org/api/v2/package/python/${version}"/><m:properties><d:Id>python</d:Id><d:Version>${version}</d:Version><d:PackageSize>${python.length}</d:PackageSize><d:PackageHashAlgorithm>SHA512</d:PackageHashAlgorithm><d:PackageHash>${createHash('sha512').update(python).digest('base64')}</d:PackageHash></m:properties></entry>`;
  const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('pypi.org/pypi/'))
      return Response.json({
        releases: {
          '3.7.1.post27': [
            {
              filename: 'triton_windows-3.7.1.post27-cp313-cp313-win_amd64.whl',
              url: 'https://files.pythonhosted.org/triton.whl',
              packagetype: 'bdist_wheel',
              size: wheel.length,
              digests: { sha256: createHash('sha256').update(wheel).digest('hex') },
            },
          ],
        },
      });
    if (url.includes('registration5'))
      return Response.json({
        packageContent: packageUrl,
        catalogEntry: 'https://api.nuget.org/v3/catalog0/deleted-entry.json',
      });
    if (url.includes('/catalog0/')) return new Response('ResourceNotFound', { status: 404 });
    if (url.includes('/api/v2/Packages('))
      return new Response(change ? change(xml) : xml, { headers: { 'content-type': 'application/atom+xml' } });
    const bytes = url.includes('triton.whl') ? wheel : python;
    return new Response(bytes, { headers: { 'content-length': String(bytes.length) } });
  }) as typeof fetch;
  const execute = vi.fn(async (_python: string, _args: string[]) => undefined);
  const input = {
    platform: 'win32' as const,
    pythonVersion: version,
    torchVersion: '2.13.0+cu130',
    cudaVersion: '13.0',
    gpuName: 'NVIDIA RTX 5080',
    gpuCapability: [12, 0] as [number, number],
    targetRoot: path.join(directory, 'acceleration'),
    downloadRoot: path.join(directory, 'acceleration-download'),
    pythonExecutable: 'python',
    fetchImpl,
    execute,
  };
  return { directory, fetchImpl, execute, input };
}

describe('H3 acceleration recovery', () => {
  it.each(['3.13.14', '3.13.15'])(
    'recovers exact Python %s integrity metadata when NuGet catalog entries disappear',
    async (version) => {
      const fixture = dependencyFixture(version);
      try {
        await expect(installH3AccelerationDependencies(fixture.input)).resolves.toMatchObject({ installed: true });
        expect(fixture.fetchImpl).toHaveBeenCalledWith(
          expect.stringContaining(`/api/v2/Packages(Id='python',Version='${version}')`),
          expect.anything()
        );
        const marker = JSON.parse(
          fs.readFileSync(path.join(fixture.input.targetRoot, '.h3-acceleration.json'), 'utf8')
        );
        expect(marker.pythonDevBundle.url).toBe(`https://www.nuget.org/api/v2/package/python/${version}`);
        expect(marker.pythonDevBundle.sha512).toMatch(/^[A-Za-z0-9+/]{86}==$/);
        expect(fixture.execute).toHaveBeenCalledTimes(3);
      } finally {
        fs.rmSync(fixture.directory, { recursive: true, force: true });
      }
    }
  );

  it.each([
    ['package identity', (xml: string) => xml.replace('<d:Id>python</d:Id>', '<d:Id>other</d:Id>')],
    [
      'Python ABI version',
      (xml: string) => xml.replace('<d:Version>3.13.14</d:Version>', '<d:Version>3.12.14</d:Version>'),
    ],
    [
      'artifact host',
      (xml: string) => xml.replace('https://www.nuget.org/api/v2/package/', 'https://untrusted.test/api/v2/package/'),
    ],
    ['artifact version', (xml: string) => xml.replace('package/python/3.13.14', 'package/python/3.12.14')],
    [
      'integrity hash',
      (xml: string) => xml.replace(/<d:PackageHash>.*?<\/d:PackageHash>/, '<d:PackageHash>invalid</d:PackageHash>'),
    ],
    ['non-XML response', (_xml: string) => 'temporarily unavailable'],
    ['empty XML response', (_xml: string) => ''],
  ] as const)('rejects invalid fallback %s before any executable setup', async (_name, change) => {
    const fixture = dependencyFixture('3.13.14', change);
    try {
      await expect(installH3AccelerationDependencies(fixture.input)).rejects.toThrow(
        'H3_ACCELERATION_PYTHON_METADATA_INVALID'
      );
      expect(fixture.execute).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(fixture.directory, { recursive: true, force: true });
    }
  });

  it('retries an old transient setup failure once, then suppresses immediate repeated startup downloads', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'h3-old-fallback-'));
    const target = path.join(directory, 'acceleration');
    fs.mkdirSync(target);
    fs.writeFileSync(
      path.join(target, '.h3-acceleration-fallback.json'),
      JSON.stringify({
        backend: 'dense',
        reason: 'H3_ACCELERATION_PYTHON_CATALOG_FAILED',
        updatedAt: '2026-01-01T00:00:00.000Z',
      })
    );
    const probe = vi.spyOn(childProcess, 'execFile').mockImplementation((...args: unknown[]) => {
      (args.at(-1) as (error: Error) => void)(new Error('network probe temporarily unavailable'));
      return {} as never;
    });
    try {
      await prepareH3Acceleration(directory, path.join(directory, 'runtime'));
      expect(probe).toHaveBeenCalledTimes(1);
      await prepareH3Acceleration(directory, path.join(directory, 'runtime'));
      expect(probe).toHaveBeenCalledTimes(1);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ['recent network failure', 'H3_ACCELERATION_PYTHON_HTTP_503', new Date().toISOString()],
    ['unsupported ABI', 'PYTHON_VERSION_UNSUPPORTED', '2026-01-01T00:00:00.000Z'],
    ['invalid integrity metadata', 'H3_ACCELERATION_PYTHON_METADATA_INVALID', '2026-01-01T00:00:00.000Z'],
  ])('does not retry %s during an ordinary startup', async (_name, reason, updatedAt) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'h3-stable-fallback-'));
    fs.mkdirSync(path.join(directory, 'acceleration'));
    fs.writeFileSync(
      path.join(directory, 'acceleration', '.h3-acceleration-fallback.json'),
      JSON.stringify({ reason, updatedAt })
    );
    const probe = vi.spyOn(childProcess, 'execFile');
    try {
      await prepareH3Acceleration(directory, path.join(directory, 'runtime'));
      expect(probe).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rechecks a changed selected runtime despite a recent fallback and missing fingerprint files', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'h3-changed-fallback-'));
    fs.mkdirSync(path.join(directory, 'acceleration'));
    fs.writeFileSync(
      path.join(directory, 'acceleration', '.h3-acceleration-fallback.json'),
      JSON.stringify({
        reason: 'PYTORCH_VERSION_UNSUPPORTED',
        updatedAt: new Date().toISOString(),
        environmentFingerprint: 'previous-environment',
      })
    );
    const probe = vi.spyOn(childProcess, 'execFile').mockImplementation((...args: unknown[]) => {
      (args.at(-1) as (error: Error) => void)(new Error('network temporarily unavailable'));
      return {} as never;
    });
    try {
      await prepareH3Acceleration(directory, path.join(directory, 'runtime'));
      expect(probe).toHaveBeenCalledTimes(1);
      const marker = JSON.parse(
        fs.readFileSync(path.join(directory, 'acceleration', '.h3-acceleration-fallback.json'), 'utf8')
      );
      expect(marker.environmentFingerprint).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('deduplicates concurrent repair attempts and preserves explicit dense mode', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'h3-deduplicated-'));
    let finish: (error: Error) => void = () => undefined;
    const probe = vi.spyOn(childProcess, 'execFile').mockImplementation((...args: unknown[]) => {
      finish = args.at(-1) as (error: Error) => void;
      return {} as never;
    });
    try {
      const first = prepareH3Acceleration(directory, path.join(directory, 'runtime'));
      const second = prepareH3Acceleration(directory, path.join(directory, 'runtime'));
      expect(probe).toHaveBeenCalledTimes(1);
      finish(new Error('network temporarily unavailable'));
      await Promise.all([first, second]);
      vi.stubEnv('AIONUI_H3_ACCEL_MODE', 'dense');
      await prepareH3Acceleration(directory, path.join(directory, 'runtime'), { retry: true });
      expect(probe).toHaveBeenCalledTimes(1);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('repairs a stale fallback even if a previous successful overlay marker remains', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'h3-stale-partial-'));
    const target = path.join(directory, 'acceleration');
    for (const relative of ['triton/__init__.py', 'include/Python.h', 'libs/python313.lib', '.h3-acceleration.json']) {
      fs.mkdirSync(path.dirname(path.join(target, relative)), { recursive: true });
      fs.writeFileSync(path.join(target, relative), '{}');
    }
    fs.writeFileSync(
      path.join(target, '.h3-acceleration-fallback.json'),
      JSON.stringify({ reason: 'H3_ACCELERATION_PYTHON_CATALOG_FAILED', updatedAt: '2026-01-01T00:00:00.000Z' })
    );
    const probe = vi.spyOn(childProcess, 'execFile').mockImplementation((...args: unknown[]) => {
      (args.at(-1) as (error: Error) => void)(new Error('network temporarily unavailable'));
      return {} as never;
    });
    try {
      await prepareH3Acceleration(directory, path.join(directory, 'runtime'));
      expect(probe).toHaveBeenCalledTimes(1);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('detaches a cancelled joining caller without cancelling the shared repair', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'h3-cancelled-join-'));
    let finish: (error: Error) => void = () => undefined;
    const probe = vi.spyOn(childProcess, 'execFile').mockImplementation((...args: unknown[]) => {
      finish = args.at(-1) as (error: Error) => void;
      return {} as never;
    });
    try {
      const first = prepareH3Acceleration(directory, path.join(directory, 'runtime'));
      const controller = new AbortController();
      const second = prepareH3Acceleration(directory, path.join(directory, 'runtime'), { signal: controller.signal });
      controller.abort(new Error('joining caller cancelled'));
      const outcome = await Promise.race([
        second.then(
          () => 'resolved',
          (error: Error) => error.message
        ),
        new Promise<string>((resolve) => setTimeout(() => resolve('still waiting'), 20)),
      ]);
      expect(outcome).toBe('joining caller cancelled');
      expect(probe).toHaveBeenCalledTimes(1);
      finish(new Error('network temporarily unavailable'));
      await first;
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('records an internal preparation deadline for cooldown while propagating user cancellation', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'h3-timeout-recovery-'));
    const expired = new AbortController();
    expired.abort(new DOMException('time limit', 'TimeoutError'));
    const originalTimeout = AbortSignal.timeout;
    let deadlines = 0;
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      deadlines++;
      return deadlines === 1 ? expired.signal : originalTimeout(ms);
    });
    const probe = vi.spyOn(childProcess, 'execFile');
    try {
      await prepareH3Acceleration(directory, path.join(directory, 'runtime'));
      const marker = JSON.parse(
        fs.readFileSync(path.join(directory, 'acceleration', '.h3-acceleration-fallback.json'), 'utf8')
      );
      expect(marker.reason).toBe('H3_ACCELERATION_PREPARATION_TIMEOUT');
      await prepareH3Acceleration(directory, path.join(directory, 'runtime'));
      expect(probe).not.toHaveBeenCalled();
      const caller = new AbortController();
      caller.abort(new Error('user stopped repair'));
      await expect(
        prepareH3Acceleration(directory, path.join(directory, 'runtime'), { signal: caller.signal, retry: true })
      ).rejects.toThrow('user stopped repair');
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each(['wheel hash', 'wheel ABI', 'development hash'])(
    'rejects corrupt cached %s instead of reaching extraction or pip',
    async (damage) => {
      const fixture = dependencyFixture();
      fs.mkdirSync(fixture.input.downloadRoot);
      const wheel = {
        url: 'https://files.pythonhosted.org/triton.whl',
        filename:
          damage === 'wheel ABI'
            ? 'triton_windows-3.7.1.post27-cp312-cp312-win_amd64.whl'
            : 'triton_windows-3.7.1.post27-cp313-cp313-win_amd64.whl',
        sha256: damage === 'wheel hash' ? undefined : 'a'.repeat(64),
        sizeBytes: 12,
      };
      const pythonDevBundle = {
        url: 'https://api.nuget.org/v3-flatcontainer/python/3.13.14/python.3.13.14.nupkg',
        sizeBytes: 24,
        sha512: damage === 'development hash' ? undefined : 'A'.repeat(86) + '==',
        archiveType: 'zip',
      };
      fs.writeFileSync(
        path.join(fixture.input.downloadRoot, 'manifest-3.13.14-3.7.1.post27.json'),
        JSON.stringify({ wheel, pythonDevBundle })
      );
      try {
        await expect(installH3AccelerationDependencies(fixture.input)).rejects.toThrow(
          /H3_ACCELERATION_(?:WHEEL_NAME_INVALID|PYTHON_METADATA_INVALID)/
        );
        expect(fixture.execute).not.toHaveBeenCalled();
        expect(fixture.fetchImpl).not.toHaveBeenCalled();
      } finally {
        fs.rmSync(fixture.directory, { recursive: true, force: true });
      }
    }
  );

  it.runIf(process.platform === 'win32')(
    'rechecks a successful legacy overlay against the current runtime without redownloading a matching wheel',
    async () => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'h3-success-fingerprint-'));
      const target = path.join(directory, 'acceleration');
      for (const relative of ['triton/__init__.py', 'include/Python.h', 'libs/python313.lib']) {
        fs.mkdirSync(path.dirname(path.join(target, relative)), { recursive: true });
        fs.writeFileSync(path.join(target, relative), '');
      }
      fs.writeFileSync(
        path.join(target, '.h3-acceleration.json'),
        JSON.stringify({ plan: { tritonVersion: '3.7.1.post27' } })
      );
      const probe = vi.spyOn(childProcess, 'execFile').mockImplementation((...args: unknown[]) => {
        (args.at(-1) as (error: null, stdout: string) => void)(
          null,
          JSON.stringify({
            python: '3.13.14',
            torch: '2.13.0',
            cuda: '13.0',
            gpu: 'NVIDIA RTX 5080',
            capability: [12, 0],
            triton: '3.7.1.post27',
          })
        );
        return {} as never;
      });
      try {
        await prepareH3Acceleration(directory, path.join(directory, 'runtime'));
        expect(probe).toHaveBeenCalledTimes(1);
        const marker = JSON.parse(fs.readFileSync(path.join(target, '.h3-acceleration.json'), 'utf8'));
        expect(marker.environmentFingerprint).toMatch(/^[a-f0-9]{64}$/);
        await prepareH3Acceleration(directory, path.join(directory, 'runtime'));
        expect(probe).toHaveBeenCalledTimes(1);
        expect(fs.existsSync(path.join(target, '.h3-acceleration-fallback.json'))).toBe(false);
        const python = path.join(directory, 'runtime', 'python_embeded', 'python.exe');
        fs.mkdirSync(path.dirname(python), { recursive: true });
        fs.writeFileSync(python, 'changed runtime');
        probe.mockImplementation((...args: unknown[]) => {
          (args.at(-1) as (error: Error) => void)(new Error('network temporarily unavailable'));
          return {} as never;
        });
        await prepareH3Acceleration(directory, path.join(directory, 'runtime'));
        expect(probe).toHaveBeenCalledTimes(2);
        expect(fs.existsSync(path.join(target, '.h3-acceleration-fallback.json'))).toBe(true);
      } finally {
        fs.rmSync(directory, { recursive: true, force: true });
      }
    }
  );
});

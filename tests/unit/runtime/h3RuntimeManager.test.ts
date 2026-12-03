import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import * as childProcess from 'node:child_process';
import { H3RuntimeManager } from '@/process/services/runtime/H3RuntimeManager';
import { H3PortableInstaller } from '@/process/services/runtime/H3PortableInstaller';
import * as acceleration from '@/process/services/runtime/h3Acceleration';

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: vi.fn(),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('H3 runtime manager', () => {
  it('rechecks a complete acceleration overlay on an authorized cold startup so runtime upgrades cannot reuse an incompatible wheel', async () => {
    const bundleRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'h3-complete-cold-start-'));
    const portableRoot = path.join(bundleRoot, 'runtime');
    for (const relative of ['python_embeded/python.exe', 'ComfyUI/main.py']) {
      fs.mkdirSync(path.dirname(path.join(portableRoot, relative)), { recursive: true });
      fs.writeFileSync(path.join(portableRoot, relative), 'fixture');
    }
    const overlay = path.join(bundleRoot, 'acceleration');
    for (const relative of ['triton/__init__.py', 'include/Python.h', 'libs/python313.lib']) {
      fs.mkdirSync(path.dirname(path.join(overlay, relative)), { recursive: true });
      fs.writeFileSync(path.join(overlay, relative), 'fixture');
    }
    const prepare = vi.spyOn(acceleration, 'prepareH3Acceleration').mockResolvedValue();
    let online = false;
    vi.spyOn(childProcess, 'spawn').mockImplementation(() => {
      online = true;
      return { kill: vi.fn() } as never;
    });
    const manager = new H3RuntimeManager(
      {
        systemStats: async () => {
          if (!online) throw new Error('offline');
          return {};
        },
      },
      { bundleRoot, portableRoot }
    );
    try {
      expect(manager.accelerationStatus().backend).toBe('sla');
      await manager.ensureStarted({ allowInstall: false, allowAccelerationInstall: true });
      expect(prepare).toHaveBeenCalledExactlyOnceWith(bundleRoot, portableRoot);
    } finally {
      manager.stop();
      fs.rmSync(bundleRoot, { recursive: true, force: true });
    }
  });
  it('does not spawn a runtime after the authorized generation is cancelled during optional dependency preparation', async () => {
    const bundleRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'h3-cancel-acceleration-'));
    const portableRoot = path.join(bundleRoot, 'runtime');
    fs.mkdirSync(path.join(portableRoot, 'python_embeded'), { recursive: true });
    fs.mkdirSync(path.join(portableRoot, 'ComfyUI'));
    fs.writeFileSync(path.join(portableRoot, 'python_embeded', 'python.exe'), 'fixture');
    fs.writeFileSync(path.join(portableRoot, 'ComfyUI', 'main.py'), 'fixture');
    const controller = new AbortController();
    const prepare = vi
      .spyOn(acceleration, 'prepareH3Acceleration')
      .mockImplementation(async (_bundle, _runtime, options) => {
        expect(options?.signal).toBe(controller.signal);
        controller.abort(new Error('generation stopped'));
      });
    const spawn = vi.spyOn(childProcess, 'spawn');
    const manager = new H3RuntimeManager(
      {
        systemStats: async () => {
          throw new Error('offline');
        },
      },
      { bundleRoot, portableRoot }
    );
    try {
      await expect(
        manager.ensureStarted({ allowInstall: false, allowAccelerationInstall: true, signal: controller.signal })
      ).rejects.toThrow('generation stopped');
      expect(prepare).toHaveBeenCalledOnce();
      expect(spawn).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(bundleRoot, 'acceleration', '.h3-acceleration-fallback.json'))).toBe(false);
    } finally {
      manager.stop();
      fs.rmSync(bundleRoot, { recursive: true, force: true });
    }
  });
  it('prepares optional acceleration for an authorized existing-runtime generation without extracting runtime or model files', async () => {
    const bundleRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'h3-approved-acceleration-'));
    const portableRoot = path.join(bundleRoot, 'runtime');
    fs.mkdirSync(path.join(portableRoot, 'python_embeded'), { recursive: true });
    fs.mkdirSync(path.join(portableRoot, 'ComfyUI'));
    fs.writeFileSync(path.join(portableRoot, 'python_embeded', 'python.exe'), 'fixture');
    fs.writeFileSync(path.join(portableRoot, 'ComfyUI', 'main.py'), 'fixture');
    const install = vi.spyOn(H3PortableInstaller.prototype, 'ensureInstalled');
    const prepare = vi.spyOn(acceleration, 'prepareH3Acceleration').mockResolvedValue();
    let started = false;
    vi.spyOn(childProcess, 'spawn').mockImplementation(() => {
      started = true;
      return { kill: vi.fn() } as never;
    });
    const manager = new H3RuntimeManager(
      {
        systemStats: async () => {
          if (!started) throw new Error('offline');
          return { ok: true };
        },
      },
      { bundleRoot, portableRoot, acceleration: { mode: 'auto' } }
    );
    try {
      await manager.ensureStarted({ allowInstall: false, allowAccelerationInstall: true });
      expect(prepare).toHaveBeenCalledExactlyOnceWith(bundleRoot, portableRoot);
      expect(install).not.toHaveBeenCalled();
    } finally {
      manager.stop();
      fs.rmSync(bundleRoot, { recursive: true, force: true });
    }
  });
  it('starts an existing portable runtime without installing or preparing models and acceleration', async () => {
    const bundleRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'h3-no-install-'));
    const portableRoot = path.join(bundleRoot, 'runtime', 'ComfyUI_windows_portable');
    fs.mkdirSync(path.join(portableRoot, 'python_embeded'), { recursive: true });
    fs.mkdirSync(path.join(portableRoot, 'ComfyUI'));
    fs.writeFileSync(path.join(portableRoot, 'python_embeded', 'python.exe'), 'fixture');
    fs.writeFileSync(path.join(portableRoot, 'ComfyUI', 'main.py'), 'fixture');
    const install = vi.spyOn(H3PortableInstaller.prototype, 'ensureInstalled').mockImplementation(() => {
      throw new Error('unexpected installation');
    });
    const models = vi.spyOn(H3PortableInstaller.prototype, 'modelsDirectory').mockImplementation(() => {
      throw new Error('unexpected model preparation');
    });
    const prepare = vi.spyOn(acceleration, 'prepareH3Acceleration').mockRejectedValue(new Error('unexpected pip'));
    let started = false;
    const spawnProcess = vi.fn(() => {
      started = true;
      return { kill: vi.fn() } as never;
    });
    const manager = new H3RuntimeManager(
      {
        systemStats: async () => {
          if (!started) throw new Error('offline');
          return { ok: true };
        },
      },
      { bundleRoot, acceleration: { mode: 'dense' }, spawnProcess }
    );
    try {
      await expect(manager.ensureStarted({ allowInstall: false })).resolves.toEqual({ ok: true });
      expect(install).not.toHaveBeenCalled();
      expect(models).not.toHaveBeenCalled();
      expect(prepare).not.toHaveBeenCalled();
      expect(spawnProcess).toHaveBeenCalledWith(
        path.join(portableRoot, 'python_embeded', 'python.exe'),
        expect.arrayContaining(['--models-directory', path.join(bundleRoot, 'models')]),
        expect.anything()
      );
    } finally {
      manager.stop();
      fs.rmSync(bundleRoot, { recursive: true, force: true });
    }
  });

  it.each([false, true])(
    'cold-starts existing auto mode with fallback marker=%s without installation',
    async (fallback) => {
      const bundleRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'h3-auto-existing-'));
      const portableRoot = path.join(bundleRoot, 'runtime', 'ComfyUI_windows_portable');
      const accelerationRoot = path.join(bundleRoot, 'acceleration');
      fs.mkdirSync(path.join(portableRoot, 'python_embeded'), { recursive: true });
      fs.mkdirSync(path.join(portableRoot, 'ComfyUI'));
      fs.writeFileSync(path.join(portableRoot, 'python_embeded', 'python.exe'), 'fixture');
      fs.writeFileSync(path.join(portableRoot, 'ComfyUI', 'main.py'), 'fixture');
      const fallbackPath = path.join(accelerationRoot, '.h3-acceleration-fallback.json');
      const fallbackContent = JSON.stringify({ backend: 'dense', reason: 'H3_ACCELERATION_PYTHON_CATALOG_FAILED' });
      if (fallback) {
        fs.mkdirSync(accelerationRoot, { recursive: true });
        fs.writeFileSync(fallbackPath, fallbackContent);
      }
      const install = vi.spyOn(H3PortableInstaller.prototype, 'ensureInstalled').mockImplementation(() => {
        throw new Error('unexpected installation');
      });
      const models = vi.spyOn(H3PortableInstaller.prototype, 'modelsDirectory').mockImplementation(() => {
        throw new Error('unexpected model preparation');
      });
      const prepare = vi.spyOn(acceleration, 'prepareH3Acceleration').mockRejectedValue(new Error('unexpected pip'));
      let started = false;
      const spawnProcess = vi.fn(() => {
        started = true;
        return { kill: vi.fn() } as never;
      });
      const manager = new H3RuntimeManager(
        {
          systemStats: async () => {
            if (!started) throw new Error('offline');
            return { ok: true };
          },
        },
        { bundleRoot, acceleration: { mode: 'auto' }, spawnProcess }
      );
      try {
        expect(manager.accelerationStatus()).toMatchObject({
          mode: 'auto',
          backend: 'dense',
          reason: fallback ? 'ACCELERATION_INSTALL_FAILED' : 'ACCEL_ROOT_NOT_CONFIGURED',
        });
        await expect(manager.ensureStarted({ allowInstall: false })).resolves.toEqual({ ok: true });
        expect(install).not.toHaveBeenCalled();
        expect(models).not.toHaveBeenCalled();
        expect(prepare).not.toHaveBeenCalled();
        expect(spawnProcess).toHaveBeenCalledExactlyOnceWith(
          path.join(portableRoot, 'python_embeded', 'python.exe'),
          [
            '-s',
            'ComfyUI/main.py',
            '--windows-standalone-build',
            '--listen',
            '127.0.0.1',
            '--port',
            '8188',
            '--disable-auto-launch',
            '--models-directory',
            path.join(bundleRoot, 'models'),
          ],
          expect.objectContaining({ cwd: portableRoot, windowsHide: true })
        );
        if (fallback) expect(fs.readFileSync(fallbackPath, 'utf8')).toBe(fallbackContent);
        expect(fs.existsSync(path.join(accelerationRoot, 'aionui_h3_accel_launcher.py'))).toBe(false);
      } finally {
        manager.stop();
        fs.rmSync(bundleRoot, { recursive: true, force: true });
      }
    }
  );

  it.each([false, true])(
    'rejects missing acceleration in existing-only explicit SLA mode with fallback marker=%s',
    async (fallback) => {
      const portableRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'h3-no-install-sla-'));
      fs.mkdirSync(path.join(portableRoot, 'python_embeded'), { recursive: true });
      fs.mkdirSync(path.join(portableRoot, 'ComfyUI'));
      fs.writeFileSync(path.join(portableRoot, 'python_embeded', 'python.exe'), 'fixture');
      fs.writeFileSync(path.join(portableRoot, 'ComfyUI', 'main.py'), 'fixture');
      const accelerationRoot = path.join(portableRoot, 'missing-accel');
      if (fallback) {
        fs.mkdirSync(accelerationRoot);
        fs.writeFileSync(path.join(accelerationRoot, '.h3-acceleration-fallback.json'), '{}');
      }
      const spawnProcess = vi.fn(() => {
        const child = Object.assign(new EventEmitter(), { kill: vi.fn() });
        queueMicrotask(() => child.emit('error', new Error('unexpected dense launch')));
        return child as never;
      });
      const prepare = vi.spyOn(acceleration, 'prepareH3Acceleration').mockRejectedValue(new Error('unexpected pip'));
      const manager = new H3RuntimeManager(
        {
          systemStats: async () => {
            throw new Error('offline');
          },
        },
        { portableRoot, acceleration: { mode: 'sla', root: accelerationRoot }, spawnProcess }
      );
      try {
        await expect(manager.ensureStarted({ allowInstall: false })).rejects.toThrow(
          `H3_ACCELERATION_DEPENDENCIES_MISSING:${fallback ? 'ACCELERATION_INSTALL_FAILED' : 'TRITON_NOT_FOUND'}`
        );
        expect(spawnProcess).not.toHaveBeenCalled();
        expect(prepare).not.toHaveBeenCalled();
        expect(fs.existsSync(path.join(portableRoot, 'comfyui-service.log'))).toBe(false);
      } finally {
        fs.rmSync(portableRoot, { recursive: true, force: true });
      }
    }
  );

  it('rejects explicit SLA when allowed preparation still leaves dependencies unavailable', async () => {
    const bundleRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'h3-explicit-sla-'));
    const portableRoot = path.join(bundleRoot, 'runtime');
    const accelerationRoot = path.join(bundleRoot, 'acceleration');
    fs.mkdirSync(path.join(portableRoot, 'python_embeded'), { recursive: true });
    fs.mkdirSync(path.join(portableRoot, 'ComfyUI'));
    fs.writeFileSync(path.join(portableRoot, 'python_embeded', 'python.exe'), 'fixture');
    fs.writeFileSync(path.join(portableRoot, 'ComfyUI', 'main.py'), 'fixture');
    const prepare = vi.spyOn(acceleration, 'prepareH3Acceleration').mockImplementation(async () => {
      fs.mkdirSync(accelerationRoot);
      fs.writeFileSync(path.join(accelerationRoot, '.h3-acceleration-fallback.json'), '{}');
    });
    const spawn = vi.spyOn(childProcess, 'spawn').mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), { kill: vi.fn() });
      queueMicrotask(() => child.emit('error', new Error('unexpected dense launch')));
      return child as never;
    });
    const manager = new H3RuntimeManager(
      {
        systemStats: async () => {
          throw new Error('offline');
        },
      },
      { bundleRoot, portableRoot, acceleration: { mode: 'sla', root: accelerationRoot } }
    );
    try {
      await expect(manager.ensureStarted({ allowInstall: true })).rejects.toThrow(
        'H3_ACCELERATION_DEPENDENCIES_MISSING:ACCELERATION_INSTALL_FAILED'
      );
      expect(prepare).toHaveBeenCalledExactlyOnceWith(bundleRoot, portableRoot);
      expect(spawn).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(portableRoot, 'comfyui-service.log'))).toBe(false);
    } finally {
      manager.stop();
      fs.rmSync(bundleRoot, { recursive: true, force: true });
    }
  });

  it('rejects a missing existing runtime without extracting the bundled archive', async () => {
    const bundleRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'h3-no-extract-'));
    const install = vi.spyOn(H3PortableInstaller.prototype, 'ensureInstalled').mockImplementation(() => {
      throw new Error('unexpected extraction');
    });
    const manager = new H3RuntimeManager(
      {
        systemStats: async () => {
          throw new Error('offline');
        },
      },
      { bundleRoot }
    );
    try {
      await expect(manager.ensureStarted({ allowInstall: false })).rejects.toThrow('H3_PORTABLE_RUNTIME_NOT_INSTALLED');
      expect(install).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(bundleRoot, { recursive: true, force: true });
    }
  });

  it('does not join an installing startup from an existing-only request', async () => {
    const portableRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'h3-install-in-flight-'));
    fs.mkdirSync(path.join(portableRoot, 'python_embeded'), { recursive: true });
    fs.mkdirSync(path.join(portableRoot, 'ComfyUI'));
    fs.writeFileSync(path.join(portableRoot, 'python_embeded', 'python.exe'), 'fixture');
    fs.writeFileSync(path.join(portableRoot, 'ComfyUI', 'main.py'), 'fixture');
    let started: () => void = () => undefined;
    let rejectPreparation: (error: Error) => void = () => undefined;
    const preparing = new Promise<void>((resolve) => {
      started = resolve;
    });
    vi.spyOn(acceleration, 'prepareH3Acceleration').mockImplementation(() => {
      started();
      return new Promise((_resolve, reject) => {
        rejectPreparation = reject;
      });
    });
    const manager = new H3RuntimeManager(
      {
        systemStats: async () => {
          throw new Error('offline');
        },
      },
      { portableRoot, acceleration: { mode: 'auto', root: path.join(portableRoot, 'missing-accel') } }
    );
    try {
      const installing = manager.ensureStarted();
      await preparing;
      const selected = expect(manager.ensureStarted({ allowInstall: false })).rejects.toThrow(
        'H3_RUNTIME_INSTALLATION_IN_PROGRESS'
      );
      rejectPreparation(new Error('PREPARATION_STOPPED'));
      await Promise.all([expect(installing).rejects.toThrow('PREPARATION_STOPPED'), selected]);
    } finally {
      fs.rmSync(portableRoot, { recursive: true, force: true });
    }
  });

  it('uses installed SLA dependencies in existing-only mode without preparing acceleration', async () => {
    const portableRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'h3-existing-sla-'));
    const accelerationRoot = path.join(portableRoot, 'acceleration');
    fs.mkdirSync(path.join(portableRoot, 'python_embeded'), { recursive: true });
    fs.mkdirSync(path.join(portableRoot, 'ComfyUI'));
    fs.writeFileSync(path.join(portableRoot, 'python_embeded', 'python.exe'), 'fixture');
    fs.writeFileSync(path.join(portableRoot, 'ComfyUI', 'main.py'), 'fixture');
    fs.mkdirSync(path.join(accelerationRoot, 'triton'), { recursive: true });
    fs.mkdirSync(path.join(accelerationRoot, 'include'));
    fs.writeFileSync(path.join(accelerationRoot, 'include', 'Python.h'), 'fixture');
    const prepare = vi.spyOn(acceleration, 'prepareH3Acceleration').mockRejectedValue(new Error('unexpected pip'));
    let started = false;
    const spawnProcess = vi.fn(() => {
      started = true;
      return { kill: vi.fn() } as never;
    });
    const manager = new H3RuntimeManager(
      {
        systemStats: async () => {
          if (!started) throw new Error('offline');
          return { ok: true };
        },
      },
      {
        portableRoot,
        acceleration: { mode: 'sla', root: accelerationRoot, pythonDevRoot: accelerationRoot },
        spawnProcess,
      }
    );
    try {
      await expect(manager.ensureStarted({ allowInstall: false })).resolves.toEqual({ ok: true });
      expect(prepare).not.toHaveBeenCalled();
      expect(spawnProcess).toHaveBeenCalledWith(
        path.join(portableRoot, 'python_embeded', 'python.exe'),
        expect.arrayContaining([path.join(accelerationRoot, 'aionui_h3_accel_launcher.py')]),
        expect.objectContaining({
          env: expect.objectContaining({
            AIONUI_H3_RUNTIME_ROOT: portableRoot,
            AIONUI_H3_ACCEL_ROOT: accelerationRoot,
          }),
        })
      );
    } finally {
      manager.stop();
      fs.rmSync(portableRoot, { recursive: true, force: true });
    }
  });

  it('preserves installation and model preparation for ordinary legacy startup', async () => {
    const bundleRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'h3-default-install-'));
    const portableRoot = path.join(bundleRoot, 'existing');
    fs.mkdirSync(path.join(portableRoot, 'python_embeded'), { recursive: true });
    fs.mkdirSync(path.join(portableRoot, 'ComfyUI'));
    fs.writeFileSync(path.join(portableRoot, 'python_embeded', 'python.exe'), 'fixture');
    fs.writeFileSync(path.join(portableRoot, 'ComfyUI', 'main.py'), 'fixture');
    const install = vi.spyOn(H3PortableInstaller.prototype, 'ensureInstalled').mockReturnValue(portableRoot);
    const models = vi
      .spyOn(H3PortableInstaller.prototype, 'modelsDirectory')
      .mockReturnValue(path.join(bundleRoot, 'models'));
    let started = false;
    const manager = new H3RuntimeManager(
      {
        systemStats: async () => {
          if (!started) throw new Error('offline');
          return { ok: true };
        },
      },
      {
        bundleRoot,
        acceleration: { mode: 'dense' },
        spawnProcess: () => {
          started = true;
          return { kill: vi.fn() } as never;
        },
      }
    );
    try {
      await expect(manager.ensureStarted()).resolves.toEqual({ ok: true });
      expect(install).toHaveBeenCalledOnce();
      expect(models).toHaveBeenCalledOnce();
    } finally {
      manager.stop();
      fs.rmSync(bundleRoot, { recursive: true, force: true });
    }
  });

  it('reports child launch errors and releases the startup lock for retry', async () => {
    const portableRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'h3-start-error-'));
    fs.mkdirSync(path.join(portableRoot, 'python_embeded'), { recursive: true });
    fs.mkdirSync(path.join(portableRoot, 'ComfyUI'));
    fs.writeFileSync(path.join(portableRoot, 'python_embeded', 'python.exe'), 'fixture');
    fs.writeFileSync(path.join(portableRoot, 'ComfyUI', 'main.py'), 'fixture');
    let spawns = 0;
    let kills = 0;
    const manager = new H3RuntimeManager(
      {
        systemStats: async () => {
          throw new Error('offline');
        },
      },
      {
        portableRoot,
        spawnProcess: () => {
          spawns++;
          const child = Object.assign(new EventEmitter(), {
            kill: () => {
              kills++;
              return true;
            },
          });
          queueMicrotask(() => child.emit('error', new Error('SPAWN_FAILED')));
          return child as never;
        },
      }
    );
    try {
      await expect(manager.ensureStarted()).rejects.toThrow('SPAWN_FAILED');
      await expect(manager.ensureStarted()).rejects.toThrow('SPAWN_FAILED');
      expect(spawns).toBe(2);
      expect(kills).toBe(2);
    } finally {
      fs.rmSync(portableRoot, { recursive: true, force: true });
    }
  });
  it('uses an already-running ComfyUI endpoint without spawning another process', async () => {
    let calls = 0;
    const manager = new H3RuntimeManager(
      {
        systemStats: async () => {
          calls += 1;
          return { ok: true };
        },
      },
      {
        portableRoot: 'missing-runtime',
        spawnProcess: () => {
          throw new Error('must not spawn');
        },
      }
    );
    await expect(manager.ensureStarted()).resolves.toEqual({ ok: true });
    expect(calls).toBe(1);
  });

  it('passes an external offline bundle root to the installer status', () => {
    const bundleRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'h3-bundle-root-'));
    const manager = new H3RuntimeManager({ systemStats: async () => ({ ok: true }) }, { bundleRoot });
    expect(manager.installStatus().bundleRoot).toBe(path.resolve(bundleRoot));
  });

  it('serializes concurrent startup attempts to one portable process', async () => {
    const portableRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'h3-runtime-manager-'));
    fs.mkdirSync(path.join(portableRoot, 'python_embeded'), { recursive: true });
    fs.mkdirSync(path.join(portableRoot, 'ComfyUI'), { recursive: true });
    fs.writeFileSync(path.join(portableRoot, 'python_embeded', 'python.exe'), 'python');
    fs.writeFileSync(path.join(portableRoot, 'ComfyUI', 'main.py'), 'main');
    let started = false;
    let spawns = 0;
    let spawnOptions: { cwd: string; windowsHide: boolean; stdio: ['ignore', number, number] } | undefined;
    const manager = new H3RuntimeManager(
      {
        systemStats: async () => {
          if (!started) throw new Error('offline');
          return { ok: true };
        },
      },
      {
        portableRoot,
        modelsDirectory: portableRoot,
        spawnProcess: (_command, _args, options) => {
          spawns += 1;
          spawnOptions = options;
          started = true;
          return {} as never;
        },
      }
    );
    const [first, second] = await Promise.all([manager.ensureStarted(), manager.ensureStarted()]);
    expect(first).toEqual({ ok: true });
    expect(second).toEqual({ ok: true });
    expect(spawns).toBe(1);
    expect(spawnOptions?.stdio[0]).toBe('ignore');
    expect(typeof spawnOptions?.stdio[1]).toBe('number');
    expect(spawnOptions?.stdio[1]).toBe(spawnOptions?.stdio[2]);
    expect(fs.existsSync(path.join(portableRoot, 'comfyui-service.log'))).toBe(true);
  });
});

it('discovers portable acceleration without machine-specific environment variables', () => {
  const bundleRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'h3-auto-discover-'));
  try {
    const portableRoot = path.join(bundleRoot, 'runtime');
    const python = path.join(portableRoot, 'python_embeded');
    fs.mkdirSync(path.join(python, 'Lib', 'site-packages', 'triton'), { recursive: true });
    fs.mkdirSync(path.join(python, 'include'), { recursive: true });
    fs.writeFileSync(path.join(python, 'include', 'Python.h'), 'fixture');
    const manager = new H3RuntimeManager({ systemStats: async () => ({}) }, { bundleRoot, portableRoot });
    expect(manager.accelerationStatus()).toMatchObject({ mode: 'auto', backend: 'sla', available: true });
    fs.rmSync(path.join(python, 'include', 'Python.h'));
    expect(manager.accelerationStatus()).toMatchObject({ backend: 'dense', reason: 'PYTHON_DEV_FILES_NOT_FOUND' });
  } finally {
    fs.rmSync(bundleRoot, { recursive: true, force: true });
  }
});

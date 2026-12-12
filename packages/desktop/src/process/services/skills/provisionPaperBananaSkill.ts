import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { skillImportTarget } from './skillImportTarget';
import { getPlatformServices } from '@/common/platform';

export const PAPERBANANA_SKILL_NAME = 'paperbanana';
type BackendRequest = <T>(method: 'GET' | 'POST' | 'PUT', endpoint: string, body?: unknown) => Promise<T>;
type SkillRecord = { name: string; location: string; source: string; is_custom: boolean };
type Context = { isPackaged: boolean; appPath: string | null; resourcesPath?: string };
type Stamp = { version: string; contentHash: string; location: string; skillHash: string; pending?: boolean };
type Result = 'imported' | 'updated' | 'current' | 'preserved';
const MUTABLE = ['configs/model_config.yaml', 'data', 'results'];

/** Resolve the installed resource bundle without depending on the chat workspace. */
export function resolvePaperBananaResourcePath(context?: Context): string {
  const paths = context ?? {
    isPackaged: getPlatformServices().paths.isPackaged(),
    appPath: getPlatformServices().paths.getAppPath(),
    resourcesPath: process.resourcesPath,
  };
  const root = paths.isPackaged
    ? (paths.resourcesPath ?? (paths.appPath ? path.dirname(paths.appPath) : undefined))
    : paths.appPath;
  if (!root) throw new Error('PaperBanana application resource root is unavailable');
  return path.resolve(root, ...(paths.isPackaged ? [] : ['resources']), 'skills', PAPERBANANA_SKILL_NAME);
}

function skillRoot(location: string): string {
  if (!path.isAbsolute(location)) throw new Error('PaperBanana skill location must be absolute');
  return path.basename(location).toLowerCase() === 'skill.md' ? path.dirname(location) : location;
}

async function exists(file: string): Promise<boolean> {
  return fs.lstat(file).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  );
}

function isRuntimeFile(root: string, file: string): boolean {
  const relative = path.relative(root, file).split(path.sep).join('/');
  return MUTABLE.includes(relative) || path.basename(file) === '__pycache__' || file.endsWith('.pyc');
}

async function hashTree(root: string, engine = false): Promise<string> {
  const hash = createHash('sha256');
  const visit = async (file: string): Promise<void> => {
    const info = await fs.lstat(file);
    if (info.isSymbolicLink()) throw new Error('PaperBanana tree must not contain symbolic links');
    const relative = path.relative(root, file).split(path.sep).join('/');
    if (engine && isRuntimeFile(root, file)) return;
    if (info.isDirectory()) {
      await (await fs.readdir(file)).toSorted().reduce<Promise<void>>(async (previous, name) => {
        await previous;
        await visit(path.join(file, name));
      }, Promise.resolve());
    } else if (info.isFile()) {
      const content = await fs.readFile(file);
      hash.update(JSON.stringify([relative, content.length]));
      hash.update(content);
    } else {
      throw new Error('PaperBanana tree contains an unsupported entry');
    }
  };
  if (!(await fs.lstat(root)).isDirectory()) throw new Error('PaperBanana tree root must be a directory');
  await visit(root);
  return hash.digest('hex');
}

async function readStamp(file: string): Promise<Stamp | undefined> {
  try {
    const stamp = JSON.parse(await fs.readFile(file, 'utf8')) as Partial<Stamp>;
    if (
      typeof stamp.version === 'string' &&
      typeof stamp.contentHash === 'string' &&
      /^[a-f0-9]{64}$/.test(stamp.contentHash) &&
      typeof stamp.skillHash === 'string' &&
      /^[a-f0-9]{64}$/.test(stamp.skillHash) &&
      typeof stamp.location === 'string' &&
      path.isAbsolute(stamp.location)
    )
      return stamp as Stamp;
  } catch {
    // A missing or corrupt stamp never grants ownership of an existing skill.
  }
  return undefined;
}

async function recoverInterruptedSync(root: string): Promise<void> {
  if (!(await exists(root))) return;
  if ((await fs.lstat(root)).isSymbolicLink()) throw new Error('PaperBanana data root must not be a symbolic link');
  const engine = path.join(root, 'engine');
  const transactions = (await fs.readdir(root)).filter((name) =>
    /^\.provision-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(name)
  );
  for (const name of transactions) {
    const directory = path.join(root, name);
    if ((await fs.lstat(directory)).isSymbolicLink()) throw new Error('Invalid PaperBanana recovery directory');
    const previous = path.join(directory, 'previous-engine');
    if (!(await exists(engine)) && (await exists(previous))) {
      await fs.rename(previous, engine);
      console.debug('[PaperBanana] Recovered an interrupted engine synchronization');
    }
    await fs.rm(directory, { recursive: true, force: true });
  }
}

/** Synchronize the pinned engine and import its instructions, preserving user data on failure. */
export async function provisionPaperBananaSkill(
  request: BackendRequest,
  resourcePath = resolvePaperBananaResourcePath(),
  dataDir = getPlatformServices().paths.getDataDir()
): Promise<Result> {
  const bundleRoot = path.resolve(resourcePath);
  const manifest = JSON.parse(await fs.readFile(path.join(bundleRoot, 'skill', 'bundle.json'), 'utf8')) as {
    name?: unknown;
    version?: unknown;
  };
  if (manifest.name !== PAPERBANANA_SKILL_NAME || typeof manifest.version !== 'string' || !manifest.version.trim()) {
    throw new Error('Invalid PaperBanana bundle manifest');
  }
  await Promise.all(
    ['skill/SKILL.md', 'skill/run.py', 'requirements.txt', 'configs/model_config.template.yaml'].map((entry) =>
      fs.access(path.join(bundleRoot, entry))
    )
  );
  if (await exists(path.join(bundleRoot, 'configs', 'model_config.yaml'))) {
    throw new Error('PaperBanana bundle must not include user credentials');
  }
  const contentHash = await hashTree(bundleRoot, true);
  const root = path.resolve(dataDir, PAPERBANANA_SKILL_NAME);
  await recoverInterruptedSync(root);
  const engine = path.join(root, 'engine');
  const stampPath = path.join(root, '.stamp.json');
  let stamp = await readStamp(stampPath);
  const skills = await request<SkillRecord[]>('GET', '/api/skills');
  if (!Array.isArray(skills)) throw new Error('PaperBanana skill inventory is unavailable');
  const existing = skills.filter((skill) => skill.name === PAPERBANANA_SKILL_NAME);
  let destination: string | undefined;
  // An interrupted first import may already have copied the instructions in Core.
  if (!stamp && existing.length === 1) {
    const pending = await readStamp(path.join(root, '.pending.json'));
    if (pending?.pending === true) {
      destination = (await skillImportTarget(request, PAPERBANANA_SKILL_NAME)).location;
      if (path.relative(pending.location, destination) === '') stamp = pending;
    }
  }
  if (existing.length) {
    const owned = existing[0];
    if (
      existing.length !== 1 ||
      !stamp ||
      owned.source !== 'custom' ||
      owned.is_custom !== true ||
      !path.isAbsolute(owned.location) ||
      path.relative(skillRoot(owned.location), skillRoot(stamp.location)) !== ''
    ) {
      return 'preserved';
    }
    try {
      if ((await hashTree(skillRoot(owned.location))) !== stamp.skillHash) return 'preserved';
    } catch {
      return 'preserved';
    }
  }
  let modifiedEngine = false;
  if (await exists(engine)) {
    try {
      const installedHash = await hashTree(engine, true);
      const emptyHash = createHash('sha256').digest('hex');
      modifiedEngine =
        installedHash !== (stamp?.contentHash ?? contentHash) && Boolean(stamp || installedHash !== emptyHash);
    } catch {
      // Never traverse or replace a linked or unreadable user tree automatically.
      return 'preserved';
    }
  }
  if (
    existing.length &&
    !modifiedEngine &&
    (await exists(engine)) &&
    !stamp?.pending &&
    stamp?.version === manifest.version &&
    stamp.contentHash === contentHash
  )
    return 'current';

  destination ??= (await skillImportTarget(request, PAPERBANANA_SKILL_NAME)).location;
  const targetRoot = skillRoot(destination);
  if (existing.length) {
    if (path.relative(targetRoot, skillRoot(existing[0].location)) !== '') return 'preserved';
  } else if (await exists(targetRoot)) {
    // Core replaces the directory by name, including unindexed user files.
    const pending = await readStamp(path.join(root, '.pending.json'));
    if (
      !pending?.pending ||
      path.relative(pending.location, destination) !== '' ||
      (await hashTree(targetRoot)) !== pending.skillHash
    )
      return 'preserved';
  }
  await fs.mkdir(root, { recursive: true });
  if ((await fs.lstat(root)).isSymbolicLink()) throw new Error('PaperBanana data root must not be a symbolic link');
  const transaction = path.join(root, `.provision-${randomUUID()}`);
  const stage = path.join(transaction, 'engine');
  const backup = modifiedEngine
    ? path.join(root, `engine.replaced-${randomUUID()}`)
    : path.join(transaction, 'previous-engine');
  const importRoot = path.join(transaction, 'instructions');
  const previousSkill = path.join(transaction, 'previous-skill');
  let swapped = false;
  let hadEngine = false;
  let completed = false;
  try {
    await fs.mkdir(transaction);
    await fs.cp(bundleRoot, stage, {
      recursive: true,
      filter: (file) => !isRuntimeFile(bundleRoot, file),
    });
    await Promise.all(
      MUTABLE.map(async (entry) => {
        const from = path.join(engine, entry);
        if (await exists(from)) {
          await fs.mkdir(path.dirname(path.join(stage, entry)), { recursive: true });
          await fs.cp(from, path.join(stage, entry), { recursive: true });
        }
      })
    );
    const config = path.join(stage, 'configs', 'model_config.yaml');
    if (!(await exists(config))) await fs.copyFile(path.join(stage, 'configs', 'model_config.template.yaml'), config);
    if ((await hashTree(stage, true)) !== contentHash)
      throw new Error('PaperBanana bundle changed during synchronization');
    await fs.mkdir(importRoot);
    await fs.copyFile(path.join(stage, 'skill', 'SKILL.md'), path.join(importRoot, 'SKILL.md'));
    await fs.writeFile(
      path.join(importRoot, 'engine-location.json'),
      JSON.stringify(
        {
          engine,
          venv: path.join(root, 'venv'),
          config: path.join(engine, 'configs', 'model_config.yaml'),
        },
        null,
        2
      ) + '\n'
    );
    const skillHash = await hashTree(importRoot);
    if (!existing.length) {
      await fs.writeFile(
        path.join(root, '.pending.json'),
        JSON.stringify({
          version: manifest.version,
          contentHash,
          skillHash,
          location: destination,
          pending: true,
        } satisfies Stamp)
      );
    }
    if (existing.length) await fs.cp(skillRoot(existing[0].location), previousSkill, { recursive: true });
    hadEngine = await exists(engine);
    if (hadEngine) await fs.rename(engine, backup);
    await fs.rename(stage, engine);
    swapped = true;
    const imported = await request<{ skill_name: string; skill_names?: string[]; failed?: unknown[] }>(
      'POST',
      '/api/skills/import',
      { skill_path: importRoot }
    );
    if (
      !imported ||
      (imported.skill_name !== PAPERBANANA_SKILL_NAME && !imported.skill_names?.includes(PAPERBANANA_SKILL_NAME)) ||
      imported.failed?.length
    ) {
      throw new Error('PaperBanana skill import did not complete');
    }
    const refreshed = await request<SkillRecord[]>('GET', '/api/skills');
    const installed = refreshed?.filter((skill) => skill.name === PAPERBANANA_SKILL_NAME);
    const target = installed?.[0];
    if (
      installed?.length !== 1 ||
      !target ||
      target.source !== 'custom' ||
      target.is_custom !== true ||
      path.relative(targetRoot, skillRoot(target.location)) !== '' ||
      (await hashTree(skillRoot(target.location))) !== skillHash
    ) {
      throw new Error('PaperBanana imported instructions could not be verified');
    }
    await fs.writeFile(
      path.join(transaction, 'stamp.json'),
      JSON.stringify({
        version: manifest.version,
        contentHash,
        location: target.location,
        skillHash,
      } satisfies Stamp)
    );
    await fs.rename(path.join(transaction, 'stamp.json'), stampPath);
    // A stale pending marker is harmless once the committed stamp exists.
    await fs.rm(path.join(root, '.pending.json'), { force: true }).catch((): undefined => undefined);
    completed = true;
    if (hadEngine && modifiedEngine) {
      console.debug('[PaperBanana] Previous engine retained after synchronization');
    }
    return existing.length ? 'updated' : 'imported';
  } catch (error) {
    if (swapped) {
      // On first import retain the writable config/data for a later retry.
      if (hadEngine) {
        await fs.rm(engine, { recursive: true, force: true });
        await fs.rename(backup, engine);
      }
      if (existing.length && (await exists(previousSkill))) {
        await fs.rm(skillRoot(existing[0].location), { recursive: true, force: true });
        await fs.cp(previousSkill, skillRoot(existing[0].location), { recursive: true });
      }
    } else if (hadEngine && (await exists(backup))) await fs.rename(backup, engine);
    throw error;
  } finally {
    // A successful transaction may leave a removable backup; failed rollback keeps it for recovery.
    if (completed || !(await exists(backup))) await fs.rm(transaction, { recursive: true, force: true });
  }
}

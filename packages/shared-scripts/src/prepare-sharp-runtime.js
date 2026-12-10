const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

function resolvePackageRoot(name, parent) {
  const resolve = createRequire(path.join(parent, 'package.json')).resolve;
  for (const suffix of ['/package.json', '/package', '']) {
    try {
      let directory = path.dirname(resolve(name + suffix));
      while (path.dirname(directory) !== directory) {
        const manifest = path.join(directory, 'package.json');
        if (fs.existsSync(manifest) && JSON.parse(fs.readFileSync(manifest, 'utf8')).name === name)
          return fs.realpathSync(directory);
        directory = path.dirname(directory);
      }
    } catch (error) {
      if (!['MODULE_NOT_FOUND', 'ERR_PACKAGE_PATH_NOT_EXPORTED'].includes(error.code)) throw error;
    }
  }
  return undefined;
}

/** Copy Sharp's installed runtime closure into a physical Node resolution tree. */
async function stageSharpRuntime({ projectRoot, destination }) {
  const packages = new Map();
  function collect(name, parent, optional = false) {
    const source = resolvePackageRoot(name, parent);
    if (!source) {
      if (optional) return;
      throw new Error(`SHARP_RUNTIME_DEPENDENCY_MISSING: ${name}`);
    }
    if (packages.has(name)) {
      if (packages.get(name).source !== source) throw new Error(`SHARP_RUNTIME_DEPENDENCY_CONFLICT: ${name}`);
      return;
    }
    const manifest = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
    packages.set(name, { source, version: manifest.version });
    for (const dependency of Object.keys(manifest.dependencies || {})) collect(dependency, source);
    for (const dependency of Object.keys(manifest.optionalDependencies || {})) collect(dependency, source, true);
  }
  collect('sharp', projectRoot);
  await fs.promises.mkdir(destination, { recursive: true });
  await Promise.all(
    [...packages].map(async ([name, { source }]) => {
      const target = path.join(destination, name);
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      await fs.promises.cp(source, target, {
        recursive: true,
        dereference: true,
        // Dependencies are staged independently, including Bun/pnpm symlinks.
        filter: (filename) => path.basename(filename) !== 'node_modules',
      });
    })
  );
}

/** Fail packaging before a target is published with missing native image support. */
function verifySharpRuntime({ destination, platform, arch }) {
  const targetArch = typeof arch === 'number' ? ['ia32', 'x64', 'arm', 'arm64', 'universal'][arch] : arch;
  const runtime = `${platform}-${targetArch}`;
  const addon = path.join(destination, '@img', `sharp-${runtime}`, 'lib', `sharp-${runtime}.node`);
  const regular = (filename) =>
    fs.existsSync(filename) && fs.statSync(filename).isFile() && fs.statSync(filename).size > 0;
  if (!regular(path.join(destination, 'sharp', 'package.json')) || !regular(addon))
    throw new Error(`SHARP_RUNTIME_TARGET_MISSING: ${runtime}; install Sharp optional dependencies for this target`);
  if (platform === 'win32') {
    const libraries = path.dirname(addon);
    if (
      !regular(path.join(libraries, 'libvips-42.dll')) ||
      !fs
        .readdirSync(libraries)
        .some((file) => /^libvips-cpp-.*\.dll$/.test(file) && regular(path.join(libraries, file)))
    )
      throw new Error(
        `SHARP_RUNTIME_TARGET_MISSING: libvips ${runtime}; install Sharp optional dependencies for this target`
      );
  } else {
    const libraries = path.join(destination, '@img', `sharp-libvips-${runtime}`, 'lib');
    const suffix = platform === 'darwin' ? '.dylib' : '.so';
    if (
      !fs.existsSync(libraries) ||
      !fs.readdirSync(libraries).some((file) => file.includes(suffix) && regular(path.join(libraries, file)))
    )
      throw new Error(
        `SHARP_RUNTIME_TARGET_MISSING: libvips ${runtime}; install Sharp optional dependencies for this target`
      );
  }
}

function verifyPackagedSharpRuntime(context) {
  verifySharpRuntime({
    destination: path.join(context.packager.projectDir, 'out/main/node_modules'),
    platform: context.electronPlatformName,
    arch: context.arch,
  });
}

module.exports = { stageSharpRuntime, verifySharpRuntime, verifyPackagedSharpRuntime };

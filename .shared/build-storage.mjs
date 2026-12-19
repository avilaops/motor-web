import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, readdirSync, renameSync, realpathSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export function inside(root, path) {
  const result = resolve(root, path);
  const rel = relative(root, result);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Caminho fora da pasta permitida: ${path}`);
  }
  return result;
}

export function linkOutput(local, destination, previousRoot) {
  mkdirSync(dirname(local), { recursive: true });
  mkdirSync(dirname(destination), { recursive: true });
  let status;
  try { status = lstatSync(local); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (status?.isSymbolicLink()) {
    const current = resolve(dirname(local), readlinkSync(local));
    if (current !== resolve(destination)) throw new Error(`Link existente aponta para outro destino: ${local}`);
    mkdirSync(destination, { recursive: true });
    if (realpathSync(local) !== realpathSync(destination)) throw new Error(`Destino inesperado: ${local}`);
    return;
  }
  if (status && !status.isDirectory()) throw new Error(`Saída existente não é uma pasta: ${local}`);
  if (status) {
    if (existsSync(destination)) {
      mkdirSync(previousRoot, { recursive: true });
      const previous = join(previousRoot, `${Date.now()}-${process.pid}`);
      renameSync(destination, previous);
    }
    // Rename preserves the existing build. No recursive deletion or merging.
    renameSync(local, destination);
  } else {
    mkdirSync(destination, { recursive: true });
  }
  try {
    symlinkSync(destination, local, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    // If linking failed after migrating a local build, put that build back.
    if (status && !existsSync(local)) renameSync(destination, local);
    throw error;
  }
}

export function repairStandaloneLinks(standalone) {
  if (process.platform !== 'win32' || !existsSync(standalone)) return 0;
  const root = realpathSync(standalone);
  let repaired = 0;
  function visit(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const file = join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        const reference = readlinkSync(file);
        const target = resolve(directory, reference);
        const rel = relative(root, target);
        if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue;
        if (!existsSync(target) || !statSync(target).isDirectory()) continue;
        try { statSync(file); }
        catch (error) {
          if (error.code !== 'EPERM') throw error;
          // Next can emit a Windows file symlink whose target is a directory.
          unlinkSync(file);
          try { symlinkSync(target, file, 'junction'); }
          catch (linkError) { symlinkSync(reference, file, 'file'); throw linkError; }
          repaired++;
        }
      } else if (entry.isDirectory()) {
        visit(file);
      }
    }
  }
  visit(root);
  return repaired;
}

export function configureStorage(repoRoot, projectKey = '.', action = 'prepare', environment = process.env) {
  if (!['prepare', 'finalize', 'info', 'materialize'].includes(action)) throw new Error(`Ação inválida: ${action}`);
  const config = JSON.parse(readFileSync(join(repoRoot, '.shared', 'storage.json'), 'utf8'));
  if (!Object.hasOwn(config.projects, projectKey)) throw new Error(`Projeto desconhecido: ${projectKey}`);
  const defaultRoot = resolve(repoRoot, config.repositoriesRoot);
  const sharedRoot = resolve(environment.REPOSITORIES_SHARED_ROOT || defaultRoot);
  const buildRoot = inside(sharedRoot, '.build');
  const repoDestination = inside(buildRoot, config.id);
  const projectRoot = projectKey === '.' ? repoRoot : inside(repoRoot, projectKey);
  const projectDestination = projectKey === '.' ? repoDestination : inside(repoDestination, projectKey);
  const outputs = config.projects[projectKey].outputs.map(output => ({
    source: inside(projectRoot, output),
    destination: inside(projectDestination, output),
    previous: inside(join(buildRoot, '.previous'), `${config.id}/${projectKey === '.' ? '_root' : projectKey}/${output}`),
    versioned: (config.projects[projectKey].versionedOutputs || []).includes(output),
  }));
  const result = { project: `${config.id}/${projectKey}`, store: resolve(environment.pnpm_config_store_dir || join(defaultRoot, '.pnpm-store')), outputs };
  if (action === 'finalize') {
    configureStorage(repoRoot, projectKey, 'prepare', environment);
    for (const output of outputs) repairStandaloneLinks(join(output.destination, 'standalone'));
    for (const output of outputs.filter(item => item.versioned)) {
      if (!existsSync(output.source)) continue;
      if (existsSync(output.destination)) {
        mkdirSync(output.previous, { recursive: true });
        renameSync(output.destination, join(output.previous, `${Date.now()}-${process.pid}`));
      }
      mkdirSync(dirname(output.destination), { recursive: true });
      cpSync(output.source, output.destination, { recursive: true });
    }
    return result;
  }
  if (action === 'prepare') {
    if (outputs.length) {
      mkdirSync(projectDestination, { recursive: true });
      const manifestPath = join(projectRoot, 'package.json');
      if (existsSync(manifestPath)) {
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
        // Node resolves dependencies and ESM type from the physical build path.
        writeFileSync(join(projectDestination, 'package.json'), JSON.stringify({ private: true, type: manifest.type || 'commonjs' }) + '\n');
      }
      const modules = join(projectRoot, 'node_modules');
      const bridge = join(projectDestination, 'node_modules');
      if (existsSync(modules)) {
        let bridgeStatus;
        try { bridgeStatus = lstatSync(bridge); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (bridgeStatus) {
          if (!bridgeStatus.isSymbolicLink() || resolve(projectDestination, readlinkSync(bridge)) !== modules) {
            throw new Error(`Pasta de dependências externa já existe com outro destino: ${bridge}`);
          }
        } else {
          symlinkSync(modules, bridge, process.platform === 'win32' ? 'junction' : 'dir');
        }
      }
    }
    for (const output of outputs) {
      if (output.versioned) {
        let status;
        try { status = lstatSync(output.source); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (status?.isSymbolicLink()) {
          if (resolve(dirname(output.source), readlinkSync(output.source)) !== output.destination) {
            throw new Error(`Snapshot versionado aponta para outro destino: ${output.source}`);
          }
          unlinkSync(output.source);
          cpSync(output.destination, output.source, { recursive: true });
        }
      } else {
        linkOutput(output.source, output.destination, output.previous);
      }
    }
  }
  if (action === 'materialize') {
    for (const output of outputs) {
      let status;
      try { status = lstatSync(output.source); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (!status?.isSymbolicLink()) continue;
      if (resolve(dirname(output.source), readlinkSync(output.source)) !== output.destination) {
        throw new Error(`Link de empacotamento aponta para outro destino: ${output.source}`);
      }
      // npm pack omits directory symlinks. Materialize only during packaging.
      unlinkSync(output.source);
      try { cpSync(output.destination, output.source, { recursive: true }); }
      catch (error) {
        if (!existsSync(output.source)) symlinkSync(output.destination, output.source, process.platform === 'win32' ? 'junction' : 'dir');
        throw error;
      }
    }
  }
  return result;
}

const invokedFile = process.argv[1] && resolve(process.argv[1]);
if (invokedFile === fileURLToPath(import.meta.url)) {
  try {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const result = configureStorage(repoRoot, process.argv[3] || '.', process.argv[2] || 'prepare');
    if (process.argv[2] === 'info') console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(`[build-storage] ${error.message}`);
    process.exitCode = 1;
  }
}

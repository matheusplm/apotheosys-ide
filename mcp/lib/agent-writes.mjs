import { randomUUID } from 'node:crypto';
import { linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import fileLock from '../../lib/file-lock.js';

const { isPidAlive, recoverLock } = fileLock;
const MAX_PATHS = 32;

export const WRITE_PARAM = {
  arquivos: {
    type: 'array', maxItems: MAX_PATHS,
    items: { type: 'string' },
    description: 'Escopos exclusivos de escrita da edição, relativos a cwd. Aceita arquivos e pastas concretos. Sem lista, a ponte reserva cwd inteiro.',
  },
};

const fold = value => process.platform === 'win32' || process.platform === 'darwin' ? value.toLowerCase() : value;

function contains(parent, child) {
  const rel = relative(parent, child);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
}

function physicalPath(file) {
  try { return realpathSync(file); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('O escopo contém um link sem destino.');
    const parent = dirname(file);
    if (parent === file) throw error;
    return resolve(physicalPath(parent), relative(parent, file));
  }
}

export function writeScopes(cwd, files) {
  const root = realpathSync(cwd);
  if (files === undefined || (Array.isArray(files) && files.length === 0)) return [fold(root)];
  if (!Array.isArray(files) || files.length > MAX_PATHS) throw new Error(`Informe até ${MAX_PATHS} escopos de escrita.`);
  return [...new Set(files.map((file) => {
    const normalized = typeof file === 'string' ? file.trim().replace(/\\/g, '/').replace(/\/+$/, '') : '';
    const invalidSegment = normalized.split('/').some(part => !part || part === '.' || part === '..' ||
      (process.platform === 'win32' && /[. ]$/.test(part)));
    if (!normalized || /[:*?"<>|\x00-\x1f]/.test(normalized) || invalidSegment) {
      throw new Error('Use caminhos relativos e concretos em arquivos.');
    }
    const scope = fold(physicalPath(resolve(root, normalized)));
    if (!contains(fold(root), scope)) throw new Error('O escopo de escrita precisa ficar dentro de cwd.');
    return scope;
  }))];
}

export async function reserveAgentWrites(dir, scopes, { signal, deadline, onWait }) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = `${process.pid}-${randomUUID()}`;
  const owner = join(dir, stamp + '.owner');
  const mutex = join(dir, 'registry.lock');
  const reservation = join(dir, stamp + '.write');
  let waiting = false;
  writeFileSync(owner, stamp, { flag: 'wx', mode: 0o600 });
  try {
    while (!signal.aborted && Date.now() < deadline) {
      let locked = false;
      try {
        linkSync(owner, mutex);
        locked = true;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        try { recoverLock(mutex); } catch (readError) {
          if (readError.code !== 'ENOENT') throw readError;
        }
      }
      if (locked) {
        try {
          let conflict = false;
          for (const file of readdirSync(dir)) {
            const match = /^(\d+)-[a-f0-9-]+\.write$/.exec(file);
            if (!match) continue;
            const other = join(dir, file);
            if (!isPidAlive(Number(match[1]))) {
              rmSync(other, { force: true });
              continue;
            }
            let paths;
            try { paths = JSON.parse(readFileSync(other, 'utf8')); }
            catch (error) { if (error.code === 'ENOENT') continue; throw error; }
            if (paths.some(path => scopes.some(scope => contains(scope, path) || contains(path, scope)))) {
              conflict = true;
              break;
            }
          }
          if (!conflict) {
            writeFileSync(reservation, JSON.stringify(scopes), { flag: 'wx', mode: 0o600 });
            return () => rmSync(reservation, { force: true });
          }
          if (!waiting) {
            waiting = true;
            onWait();
          }
        } finally {
          rmSync(mutex, { force: true });
        }
      }
      try { await delay(Math.min(250, Math.max(0, deadline - Date.now())), undefined, { signal }); }
      catch (error) { if (!signal.aborted) throw error; }
    }
    return null;
  } finally {
    rmSync(owner, { force: true });
  }
}

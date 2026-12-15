#!/usr/bin/env node
// Prepara o que o índice interno precisa para gerar embeddings sem rede no uso: pesos e tokenizer do
// multilingual-e5-small quantizado e o runtime ONNX de CPU da plataforma alvo.
// Tudo fixado por versão e SHA-256; o download fica num cache local e só acontece no build.
//
//   node scripts/index-runtime.mjs                       # index-runtime/ do checkout (desenvolvimento)
//   node scripts/index-runtime.mjs --target <pasta> --platform linux --arch x64
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const CACHE = path.join(ROOT, '.index-runtime-cache');

export const MODEL = {
  name: 'intfloat/multilingual-e5-small',
  license: 'MIT',
  source: 'Xenova/multilingual-e5-small',
  revision: '761b726dd34fb83930e26aab4e9ac3899aa1fa78',
  files: {
    'model/model_quantized.onnx': { from: 'onnx/model_quantized.onnx', sha256: 'f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193' },
    'model/tokenizer.json': { from: 'tokenizer.json', sha256: '0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39' },
    'model/tokenizer_config.json': { from: 'tokenizer_config.json', sha256: 'a1d6bc8734a6f635dc158508bef000f8e2e5a759c7d92f984b2c86e5ff53425b' },
    'model/config.json': { from: 'config.json', sha256: 'cb99455288675345e1a4f411438d5d0adbba5fbd3a67ea4fb03c015433b996c1' },
  },
};
export const ORT_VERSION = '1.31.1';
const ORT_LICENSE = `https://raw.githubusercontent.com/microsoft/onnxruntime/v${ORT_VERSION}/LICENSE`;
const MODEL_LICENSE = `Modelo: intfloat/multilingual-e5-small (https://huggingface.co/intfloat/multilingual-e5-small),
declarado pelos autores sob a licença MIT. Conversão ONNX quantizada: Xenova/multilingual-e5-small.

MIT License

Copyright (c) the authors of intfloat/multilingual-e5-small

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
associated documentation files (the "Software"), to deal in the Software without restriction,
including without limitation the rights to use, copy, modify, merge, publish, distribute,
sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or
substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT
NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES
OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
`;
// só CPU: os provedores DirectML do Windows não são usados e somam 36 MB
const DROP = { win32: ['DirectML.dll', 'dxcompiler.dll'] };

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

async function download(url, dest) {
  const response = await fetch(url, { redirect: 'follow' });
  if (!response.ok) throw new Error(`download falhou (${response.status}) em ${url}`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.part`;
  fs.writeFileSync(tmp, Buffer.from(await response.arrayBuffer()));
  fs.renameSync(tmp, dest);
}

async function ensureModel(cache, log) {
  for (const [rel, { from, sha256: want }] of Object.entries(MODEL.files)) {
    const file = path.join(cache, 'model-' + MODEL.revision.slice(0, 12), rel);
    if (fs.existsSync(file) && sha256(file) === want) continue;
    log(`baixando ${MODEL.source}/${from}`);
    await download(`https://huggingface.co/${MODEL.source}/resolve/${MODEL.revision}/${from}`, file);
    const got = sha256(file);
    if (got !== want) {
      fs.rmSync(file, { force: true });
      throw new Error(`SHA-256 inesperado em ${rel}: ${got}`);
    }
  }
  return path.join(cache, 'model-' + MODEL.revision.slice(0, 12));
}

function ensureOrt(cache, log) {
  const dir = path.join(cache, `ort-${ORT_VERSION}`);
  const pkg = path.join(dir, 'node_modules', 'onnxruntime-node', 'package.json');
  const common = path.join(dir, 'node_modules', 'onnxruntime-common', 'package.json');
  const ok = [pkg, common].every(f => fs.existsSync(f) && JSON.parse(fs.readFileSync(f, 'utf8')).version === ORT_VERSION);
  if (!ok) {
    log(`instalando onnxruntime-node ${ORT_VERSION}`);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    // sem scripts: o postinstall só baixaria binários de CUDA, que o índice não usa
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const r = spawnSync(npm, ['install', '--prefix', dir, '--no-save', '--no-package-lock', '--ignore-scripts', '--no-audit', '--no-fund', `onnxruntime-node@${ORT_VERSION}`], { stdio: 'inherit', shell: process.platform === 'win32' });
    if (r.status !== 0) throw new Error('npm install do onnxruntime-node falhou');
  }
  return path.join(dir, 'node_modules');
}

async function ensureLicense(cache, log) {
  const file = path.join(cache, `onnxruntime-${ORT_VERSION}-LICENSE.txt`);
  if (!fs.existsSync(file)) {
    log('baixando a licença do ONNX Runtime');
    await download(ORT_LICENSE, file);
  }
  return file;
}

function copyDir(src, dest, skip = () => false) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (skip(from, entry)) continue;
    if (entry.isDirectory()) copyDir(from, to, skip);
    else if (entry.isFile()) fs.copyFileSync(from, to);
  }
}

export async function prepareIndexRuntime({ target = path.join(ROOT, 'index-runtime'), platform = process.platform, arch = process.arch, cache = CACHE, log = (m) => console.log(`[índice] ${m}`) } = {}) {
  const modelDir = await ensureModel(cache, log);
  const modules = ensureOrt(cache, log);
  const license = await ensureLicense(cache, log);
  const binDir = path.join(modules, 'onnxruntime-node', 'bin', 'napi-v6', platform, arch);
  if (!fs.existsSync(path.join(binDir, 'onnxruntime_binding.node'))) throw new Error(`o onnxruntime-node ${ORT_VERSION} não tem binário para ${platform}/${arch}`);

  fs.rmSync(target, { recursive: true, force: true });
  copyDir(modelDir, target);
  const out = path.join(target, 'node_modules');
  copyDir(path.join(modules, 'onnxruntime-common'), path.join(out, 'onnxruntime-common'));
  const ortSrc = path.join(modules, 'onnxruntime-node');
  copyDir(ortSrc, path.join(out, 'onnxruntime-node'), (from, entry) => {
    const rel = path.relative(ortSrc, from).split(path.sep);
    if (rel[0] === 'script') return true;
    if (rel[0] === 'bin' && rel.length >= 3 && rel[2] !== platform) return true;
    if (rel[0] === 'bin' && rel.length >= 4 && rel[3] !== arch) return true;
    return entry.isFile() && (DROP[platform] || []).includes(entry.name);
  });
  fs.copyFileSync(license, path.join(target, 'ONNXRUNTIME-LICENSE.txt'));
  fs.writeFileSync(path.join(target, 'MODEL-LICENSE.txt'), MODEL_LICENSE);

  const files = {};
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else files[path.relative(target, full).split(path.sep).join('/')] = sha256(full);
    }
  };
  walk(target);
  const manifest = { model: MODEL.name, license: MODEL.license, source: `${MODEL.source}@${MODEL.revision}`, onnxruntime: ORT_VERSION, platform, arch, dimensions: 384, files };
  fs.writeFileSync(path.join(target, 'manifest.json'), JSON.stringify(manifest, null, 2));
  const bytes = Object.keys(files).reduce((sum, rel) => sum + fs.statSync(path.join(target, rel)).size, 0);
  log(`runtime do índice pronto em ${target} (${platform}/${arch}, ${(bytes / 1048576).toFixed(1)} MB)`);
  return { target, bytes, manifest };
}

// confere o runtime já copiado: arquivos do manifesto presentes e com o hash registrado
export function verifyIndexRuntime(target, { platform, arch } = {}) {
  const manifest = JSON.parse(fs.readFileSync(path.join(target, 'manifest.json'), 'utf8'));
  if ((platform && manifest.platform !== platform) || (arch && manifest.arch !== arch)) throw new Error(`runtime do índice é de ${manifest.platform}/${manifest.arch}`);
  for (const [rel, want] of Object.entries(manifest.files)) {
    const file = path.join(target, ...rel.split('/'));
    if (!fs.existsSync(file) || sha256(file) !== want) throw new Error(`runtime do índice com ${rel} ausente ou alterado`);
  }
  for (const [rel, { sha256: want }] of Object.entries(MODEL.files)) {
    if (manifest.files[rel] !== want) throw new Error(`modelo do índice diferente do fixado: ${rel}`);
  }
  return manifest;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (name) => {
    const i = process.argv.indexOf(name);
    return i >= 0 ? process.argv[i + 1] : undefined;
  };
  prepareIndexRuntime({
    target: arg('--target') ? path.resolve(arg('--target')) : undefined,
    platform: arg('--platform'),
    arch: arg('--arch'),
  }).catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}

'use strict';
// Embeddings locais com o multilingual-e5-small quantizado, em CPU, com uma thread.
// O modelo só serve para embeddings: quem interpreta e responde continua sendo Gemini, Claude ou Codex.
// Carrega sob demanda e descarrega depois de um tempo ocioso para devolver a memória.
const fs = require('node:fs');
const path = require('node:path');
const { UnigramTokenizer } = require('./tokenizer');

const MODEL_FILE = 'model_quantized.onnx';
const MAX_TOKENS = 256;
const IDLE_MS = 5 * 60 * 1000;

function readManifest(runtimeDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(runtimeDir, 'manifest.json'), 'utf8'));
  } catch {
    return null;
  }
}

function runtimeFiles(runtimeDir) {
  return {
    model: path.join(runtimeDir, 'model', MODEL_FILE),
    tokenizer: path.join(runtimeDir, 'model', 'tokenizer.json'),
    ort: path.join(runtimeDir, 'node_modules', 'onnxruntime-node'),
  };
}

class Embedder {
  constructor(runtimeDir, { idleMs = IDLE_MS, maxTokens = MAX_TOKENS, log = () => {} } = {}) {
    this.runtimeDir = runtimeDir;
    this.idleMs = idleMs;
    this.maxTokens = maxTokens;
    this.log = log;
    this.session = null;
    this.loading = null;
    this.timer = null;
    this.failed = null;
    const manifest = runtimeDir ? readManifest(runtimeDir) : null;
    const digest = manifest?.files?.[`model/${MODEL_FILE}`] || '';
    this.model = `e5-small-q8:${digest.slice(0, 12) || 'local'}`;
    this.dimensions = 384;
  }

  available() {
    if (!this.runtimeDir || this.failed) return false;
    const f = runtimeFiles(this.runtimeDir);
    return fs.existsSync(f.model) && fs.existsSync(f.tokenizer) && fs.existsSync(f.ort);
  }

  ready() {
    return !!this.session;
  }

  async load() {
    if (this.session) return;
    if (!this.loading) {
      this.loading = (async () => {
        const f = runtimeFiles(this.runtimeDir);
        const started = Date.now();
        const ort = require(f.ort);
        this.tokenizer = UnigramTokenizer.fromFile(f.tokenizer);
        this.session = await ort.InferenceSession.create(f.model, {
          executionProviders: ['cpu'], intraOpNumThreads: 1, interOpNumThreads: 1, executionMode: 'sequential', graphOptimizationLevel: 'all',
        });
        this.ort = ort;
        this.log(`modelo carregado em ${Date.now() - started} ms`);
      })().catch((error) => {
        this.failed = error;
        this.log(`modelo indisponível: ${error.message}`);
        throw error;
      }).finally(() => {
        this.loading = null;
      });
    }
    await this.loading;
  }

  scheduleUnload() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.unload(), this.idleMs);
    this.timer.unref?.();
  }

  async unload() {
    clearTimeout(this.timer);
    const session = this.session;
    this.session = null;
    this.tokenizer = null;
    if (session) {
      try { await session.release(); } catch { /* já liberada */ }
      this.log('modelo descarregado por ociosidade');
    }
  }

  // kind: "query" para a pergunta, "passage" para os trechos (prefixos do e5)
  async embed(texts, kind = 'passage') {
    if (!texts.length) return [];
    await this.load();
    clearTimeout(this.timer);
    try {
      const encoded = texts.map(t => this.tokenizer.encode(`${kind}: ${t}`, this.maxTokens));
      const width = Math.max(...encoded.map(e => e.length));
      const n = encoded.length;
      const ids = new BigInt64Array(n * width).fill(BigInt(this.tokenizer.padId));
      const mask = new BigInt64Array(n * width);
      encoded.forEach((e, row) => e.forEach((id, col) => {
        ids[row * width + col] = BigInt(id);
        mask[row * width + col] = 1n;
      }));
      const feeds = {
        input_ids: new this.ort.Tensor('int64', ids, [n, width]),
        attention_mask: new this.ort.Tensor('int64', mask, [n, width]),
      };
      if (this.session.inputNames.includes('token_type_ids')) feeds.token_type_ids = new this.ort.Tensor('int64', new BigInt64Array(n * width), [n, width]);
      const out = await this.session.run(feeds);
      const hidden = out[this.session.outputNames[0]];
      const [, seq, dim] = hidden.dims;
      const data = hidden.data;
      // média dos tokens reais (sem preenchimento) e normalização L2
      return encoded.map((e, row) => {
        const vec = new Float32Array(dim);
        for (let t = 0; t < e.length; t++) {
          const base = (row * seq + t) * dim;
          for (let k = 0; k < dim; k++) vec[k] += data[base + k];
        }
        let norm = 0;
        for (let k = 0; k < dim; k++) { vec[k] /= e.length; norm += vec[k] * vec[k]; }
        norm = Math.sqrt(norm) || 1;
        for (let k = 0; k < dim; k++) vec[k] /= norm;
        return vec;
      });
    } finally {
      this.scheduleUnload();
    }
  }
}

module.exports = { Embedder, readManifest, runtimeFiles, MODEL_FILE };

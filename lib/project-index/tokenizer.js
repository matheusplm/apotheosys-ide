'use strict';
// Tokenizador Unigram (SentencePiece) do multilingual-e5-small, lido do tokenizer.json do modelo.
// Reproduz o pipeline do XLM-RoBERTa: normalização NFKC, espaços repetidos viram um, Metaspace ("\u2581")
// e Viterbi sobre as peças. Peças desconhecidas viram <unk> e unks seguidos se fundem, como no original.
const fs = require('node:fs');

const META = '\u2581';
const UNK_PENALTY = 10;
// palavra gigante (base64, minificado) não ajuda a busca e deixaria o Viterbi caro
const MAX_WORD = 120;

class UnigramTokenizer {
  constructor(json) {
    const model = json && json.model;
    if (!model || model.type !== 'Unigram' || !Array.isArray(model.vocab)) throw new Error('tokenizer.json sem modelo Unigram');
    const special = new Set((json.added_tokens || []).filter(t => t.special).map(t => t.id));
    this.unkId = Number.isInteger(model.unk_id) ? model.unk_id : 3;
    this.ids = new Map();
    this.scores = new Float64Array(model.vocab.length);
    let maxLen = 1;
    let minScore = Infinity;
    model.vocab.forEach(([piece, score], id) => {
      this.scores[id] = score;
      if (special.has(id) || id === this.unkId) return;
      this.ids.set(piece, id);
      if (piece.length > maxLen) maxLen = piece.length;
      if (score < minScore) minScore = score;
    });
    this.maxLen = maxLen;
    this.unkScore = minScore - UNK_PENALTY;
    const id = (text, fallback) => (json.added_tokens || []).find(t => t.content === text)?.id ?? fallback;
    this.bosId = id('<s>', 0);
    this.padId = id('<pad>', 1);
    this.eosId = id('</s>', 2);
  }

  static fromFile(file) {
    return new UnigramTokenizer(JSON.parse(fs.readFileSync(file, 'utf8')));
  }

  normalize(text) {
    return String(text || '')
      .normalize('NFKC')
      .replace(/[\t\n\r\f\v\u00a0\u2028\u2029\u200b-\u200d\ufeff]/g, ' ')
      .replace(/[\u0000-\u0008\u000e-\u001f\u007f]/g, '')
      .replace(/ {2,}/g, ' ');
  }

  // Metaspace: espaços viram U+2581, com um na frente, e cada palavra leva o U+2581 que a precede.
  words(normalized) {
    if (!normalized) return [];
    // o prefixo só entra se o texto ainda não começa com espaço
    const replaced = (normalized[0] === ' ' ? '' : META) + normalized.replace(/ /g, META);
    const out = [];
    let start = 0;
    for (let i = 1; i <= replaced.length; i++) {
      if (i === replaced.length || replaced[i] === META) {
        if (i > start) out.push(replaced.slice(start, i));
        start = i;
      }
    }
    return out;
  }

  viterbi(word, out) {
    const n = word.length;
    const best = new Float64Array(n + 1).fill(-Infinity);
    const from = new Int32Array(n + 1).fill(-1);
    const piece = new Int32Array(n + 1).fill(-1);
    best[0] = 0;
    for (let i = 0; i < n; i++) {
      if (best[i] === -Infinity) continue;
      const code = word.codePointAt(i);
      const charLen = code > 0xffff ? 2 : 1;
      let single = false;
      const limit = Math.min(n, i + this.maxLen);
      for (let j = i + 1; j <= limit; j++) {
        const id = this.ids.get(word.slice(i, j));
        if (id === undefined) continue;
        if (j - i === charLen) single = true;
        const score = best[i] + this.scores[id];
        if (score > best[j]) {
          best[j] = score;
          from[j] = i;
          piece[j] = id;
        }
      }
      if (!single) {
        const j = i + charLen;
        const score = best[i] + this.unkScore;
        if (score > best[j]) {
          best[j] = score;
          from[j] = i;
          piece[j] = this.unkId;
        }
      }
    }
    const ids = [];
    for (let j = n; j > 0; j = from[j]) ids.push(piece[j]);
    ids.reverse();
    for (const id of ids) {
      if (id === this.unkId && out[out.length - 1] === this.unkId) continue;
      out.push(id);
    }
  }

  // ids com <s> ... </s>, cortados em maxTokens (o corte preserva o </s> final)
  encode(text, maxTokens = 512) {
    const body = [];
    const room = Math.max(1, maxTokens - 2);
    for (const raw of this.words(this.normalize(text))) {
      for (let at = 0; at < raw.length && body.length < room; at += MAX_WORD) this.viterbi(raw.slice(at, at + MAX_WORD), body);
      if (body.length >= room) break;
    }
    return [this.bosId, ...body.slice(0, room), this.eosId];
  }
}

module.exports = { UnigramTokenizer };

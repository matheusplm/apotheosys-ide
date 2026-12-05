'use strict';
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const MAX_BODY = 4 * 1024 * 1024;
const DEFAULT_DIR = path.join(os.homedir(), '.apotheosys-ide', 'projects');

function normProjectPath(p) {
  const resolved = path.resolve(String(p || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function projectKey(cwd) {
  return crypto.createHash('sha256').update(normProjectPath(cwd)).digest('hex').slice(0, 16);
}

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    return !!(e && e.code === 'EPERM');
  }
}

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    const data = JSON.parse(raw);
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

function requestJson(urlStr, token, method, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const payload = body !== undefined ? JSON.stringify(body) : null;
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    };
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method: method || 'GET',
        headers,
        timeout: timeoutMs || 4000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed = null;
          try {
            parsed = raw ? JSON.parse(raw) : {};
          } catch {
            parsed = { raw };
          }
          if (res.statusCode >= 200 && res.statusCode < 300) resolve(parsed);
          else reject(Object.assign(new Error((parsed && parsed.error) || `HTTP ${res.statusCode}`), { statusCode: res.statusCode }));
        });
      }
    );
    req.on('timeout', () => req.destroy(Object.assign(new Error('Tempo esgotado'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function requestNdjsonStream(urlStr, token, body, onEvent, opts) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const payload = JSON.stringify(body || {});
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          Accept: 'application/x-ndjson',
        },
      },
      (res) => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            let msg = `HTTP ${res.statusCode}`;
            try {
              const j = JSON.parse(raw);
              if (j && j.error) msg = j.error;
            } catch {}
            reject(Object.assign(new Error(msg), { statusCode: res.statusCode }));
          });
          return;
        }
        let buf = '';
        let finalResult = null;
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          buf += chunk;
          let idx;
          while ((idx = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line) continue;
            try {
              const evt = JSON.parse(line);
              if (evt && evt.type === '__done__') finalResult = evt;
              else if (onEvent) onEvent(evt);
            } catch {}
          }
        });
        res.on('end', () => {
          if (buf.trim()) {
            try {
              const evt = JSON.parse(buf.trim());
              if (evt && evt.type === '__done__') finalResult = evt;
              else if (onEvent) onEvent(evt);
            } catch {}
          }
          resolve(finalResult || { ok: true });
        });
        res.on('error', reject);
      }
    );
    if (opts && opts.onRequest) opts.onRequest(req);
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function readHttpBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('Corpo da requisição grande demais'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error('JSON inválido'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

class ProjectOrchestrator {
  constructor(opts) {
    const o = opts || {};
    this.cwd = path.resolve(String(o.cwd || process.cwd()));
    this.projectName = path.basename(this.cwd);
    this.key = projectKey(this.cwd);
    this.registryDir = o.registryDir || DEFAULT_DIR;
    this.registryFile = path.join(this.registryDir, `${this.key}.json`);
    this.executor = o.executor || null;
    this.onCancelActive = o.onCancelActive || null;
    this.onAnswerPermission = o.onAnswerPermission || null;
    this.getOrchestratorLabel = o.getOrchestratorLabel || (() => '');
    this.onStateChange = o.onStateChange || null;
    this.role = 'none';
    this.server = null;
    this.port = 0;
    this.token = '';
    this.remoteHost = null;
    this.channels = new Map();
    this.localSinks = new Map();
    this.remoteEventStreams = new Map();
    this.queue = [];
    this.activeItem = null;
    this.disposed = false;
    this.ensuring = null;
    this.instanceId = crypto.randomBytes(6).toString('hex');
  }

  notifyState() {
    if (typeof this.onStateChange === 'function') {
      try {
        this.onStateChange(this.snapshot());
      } catch {}
    }
  }

  registerChannel(channelId, info, sink) {
    const id = String(channelId || '').trim();
    if (!id) return null;
    const prev = this.channels.get(id);
    const entry = {
      channelId: id,
      label: String((info && info.label) || (prev && prev.label) || id),
      windowPid: Number((info && info.windowPid) || (prev && prev.windowPid) || process.pid),
      isRemote: !!(info && info.isRemote),
      status: (prev && prev.status) || 'idle',
      lastPrompt: (info && info.lastPrompt !== undefined ? String(info.lastPrompt) : prev && prev.lastPrompt) || '',
      updatedAt: Date.now(),
    };
    this.channels.set(id, entry);
    if (sink) this.localSinks.set(id, sink);
    if (this.role === 'client' && this.remoteHost && !entry.isRemote) {
      requestJson(`${this.remoteHost.url}/channels/register`, this.remoteHost.token, 'POST', {
        channelId: entry.channelId,
        label: entry.label,
        windowPid: entry.windowPid,
      }).catch(() => {});
    }
    this.notifyState();
    return entry;
  }

  updateChannelLabel(channelId, label) {
    const id = String(channelId || '').trim();
    const cur = this.channels.get(id);
    if (!cur) return;
    cur.label = String(label || cur.label);
    cur.updatedAt = Date.now();
    if (this.role === 'client' && this.remoteHost && !cur.isRemote) {
      requestJson(`${this.remoteHost.url}/channels/register`, this.remoteHost.token, 'POST', {
        channelId: cur.channelId,
        label: cur.label,
        windowPid: cur.windowPid,
      }).catch(() => {});
    }
    this.notifyState();
  }

  unregisterChannel(channelId) {
    const id = String(channelId || '').trim();
    const cur = this.channels.get(id);
    this.channels.delete(id);
    this.localSinks.delete(id);
    this.remoteEventStreams.delete(id);
    this.queue = this.queue.filter((item) => {
      if (item.channelId !== id) return true;
      item.reject(new Error('Chat fechado antes da execução.'));
      return false;
    });
    if (this.role === 'client' && this.remoteHost && cur && !cur.isRemote) {
      requestJson(`${this.remoteHost.url}/channels/unregister`, this.remoteHost.token, 'POST', { channelId: id }).catch(() => {});
    }
    this.notifyState();
  }

  async probeRegistry() {
    const info = readJsonSafe(this.registryFile);
    if (!info || !info.port || !info.token) return null;
    if (info.instanceId === this.instanceId && this.role === 'host') return { self: true, info };
    if (!isPidAlive(info.pid)) return null;
    const url = `http://127.0.0.1:${info.port}`;
    try {
      const health = await requestJson(`${url}/health`, info.token, 'GET', undefined, 1500);
      if (health && health.ok && health.projectKey === this.key) {
        return { self: false, url, token: info.token, pid: info.pid, health };
      }
    } catch {}
    return null;
  }

  async ensureRole() {
    if (this.disposed) return this.role;
    if (this.role === 'host' && this.server) return 'host';
    if (this.role === 'client' && this.remoteHost) {
      try {
        const h = await requestJson(`${this.remoteHost.url}/health`, this.remoteHost.token, 'GET', undefined, 1200);
        if (h && h.ok) return 'client';
      } catch {
        this.remoteHost = null;
        this.role = 'none';
      }
    }
    if (this.ensuring) return this.ensuring;
    this.ensuring = (async () => {
      try {
        const existing = await this.probeRegistry();
        if (existing && !existing.self) {
          this.role = 'client';
          this.remoteHost = { url: existing.url, token: existing.token, pid: existing.pid };
          for (const ch of this.channels.values()) {
            if (!ch.isRemote) {
              requestJson(`${this.remoteHost.url}/channels/register`, this.remoteHost.token, 'POST', {
                channelId: ch.channelId,
                label: ch.label,
                windowPid: ch.windowPid,
              }).catch(() => {});
            }
          }
          this.notifyState();
          return 'client';
        }
        await this.startHost();
        return 'host';
      } finally {
        this.ensuring = null;
      }
    })();
    return this.ensuring;
  }

  async startHost() {
    if (this.server) {
      this.role = 'host';
      return;
    }
    this.token = crypto.randomBytes(32).toString('hex');
    const server = http.createServer((req, res) => {
      this.handleHttp(req, res).catch((e) => {
        if (!res.headersSent) {
          res.writeHead(e.statusCode || 500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: e.message || String(e) }));
        } else {
          try {
            res.end();
          } catch {}
        }
      });
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    this.server = server;
    this.port = server.address().port;
    this.role = 'host';
    this.remoteHost = null;
    atomicWriteJson(this.registryFile, {
      projectKey: this.key,
      cwd: this.cwd,
      pid: process.pid,
      port: this.port,
      token: this.token,
      instanceId: this.instanceId,
      startedAt: Date.now(),
    });
    this.notifyState();
  }

  verifyAuth(req) {
    const auth = String(req.headers.authorization || '');
    if (!auth.startsWith('Bearer ')) return false;
    const given = auth.slice(7);
    const a = Buffer.from(given);
    const b = Buffer.from(this.token);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  async handleHttp(req, res) {
    if (!this.verifyAuth(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Não autorizado' }));
      return;
    }
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = u.pathname;

    if (req.method === 'GET' && pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          projectKey: this.key,
          cwd: this.cwd,
          pid: process.pid,
          orchestrator: this.getOrchestratorLabel(),
          channelsCount: this.channels.size,
          queueLength: this.queue.length,
        })
      );
      return;
    }

    if (req.method === 'GET' && pathname === '/channels') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ...this.snapshot() }));
      return;
    }

    if (req.method === 'POST' && pathname === '/channels/register') {
      const body = await readHttpBody(req);
      const entry = this.registerChannel(body.channelId, {
        label: body.label,
        windowPid: body.windowPid,
        isRemote: true,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, channel: entry }));
      return;
    }

    if (req.method === 'POST' && pathname === '/channels/unregister') {
      const body = await readHttpBody(req);
      this.unregisterChannel(body.channelId);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === 'POST' && pathname === '/channels/notify') {
      const body = await readHttpBody(req);
      const delivered = this.notifyChannel(body.channelId, body.message);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: delivered }));
      return;
    }

    if (req.method === 'POST' && pathname === '/permission') {
      const body = await readHttpBody(req);
      if (this.onAnswerPermission) this.onAnswerPermission(body.reqId, body.optionId);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === 'POST' && pathname === '/cancel') {
      const body = await readHttpBody(req);
      const cancelled = this.cancelChannelLocal(body.channelId);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, cancelled }));
      return;
    }

    if (req.method === 'POST' && pathname === '/dispatch') {
      const body = await readHttpBody(req);
      const channelId = String(body.channelId || `remote-${crypto.randomBytes(4).toString('hex')}`);
      this.registerChannel(channelId, {
        label: body.label || channelId,
        windowPid: body.windowPid || 0,
        isRemote: true,
        lastPrompt: String(body.text || '').slice(0, 120),
      });

      res.writeHead(200, {
        'Content-Type': 'application/x-ndjson',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });

      let closed = false;
      const writeEvent = (evt) => {
        if (closed || res.writableEnded) return;
        try {
          res.write(JSON.stringify(evt) + '\n');
        } catch {}
      };
      this.remoteEventStreams.set(channelId, writeEvent);

      req.on('close', () => {
        if (!res.writableEnded) {
          closed = true;
          this.cancelChannelLocal(channelId);
        }
        if (this.remoteEventStreams.get(channelId) === writeEvent) this.remoteEventStreams.delete(channelId);
      });

      try {
        const result = await this.enqueueLocal(
          {
            channelId,
            label: body.label || channelId,
            text: String(body.text || ''),
            attach: !!body.attach,
            labelTag: body.labelTag || null,
            images: Array.isArray(body.images) ? body.images : [],
            isRemote: true,
          },
          { post: writeEvent }
        );
        writeEvent({ type: '__done__', ok: true, result });
      } catch (e) {
        writeEvent({ type: '__done__', ok: false, error: e && e.message ? e.message : String(e) });
      } finally {
        if (this.remoteEventStreams.get(channelId) === writeEvent) this.remoteEventStreams.delete(channelId);
        if (!res.writableEnded) res.end();
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Rota não encontrada' }));
  }

  buildChannelContextNote(activeChannelId) {
    const active = this.channels.get(activeChannelId);
    const activeName = (active && active.label) || activeChannelId || 'Chat principal';
    const others = [...this.channels.values()]
      .filter((c) => c.channelId !== activeChannelId)
      .map((c) => {
        const st = c.status === 'running' ? 'orquestrando' : c.status === 'queued' ? 'na fila' : 'ocioso';
        return `${c.label} (${c.channelId}, ${st}${c.isRemote ? ', outra janela' : ''})`;
      });
    const parts = [
      `[Orquestrador único do projeto "${this.projectName}" · Canal remetente: ${activeName} (${activeChannelId}).`,
    ];
    if (others.length) {
      parts.push(`Outros chats abertos neste projeto: ${others.join('; ')}.`);
    }
    if (this.queue.length) {
      parts.push(`Há ${this.queue.length} pedido(s) aguardando na fila de outros chats deste projeto.`);
    }
    parts.push('Use somente o histórico e o Livro deste canal. Outros chats são tarefas independentes; não responda a eles com project_chat_notify para substituir a resposta a este pedido.]');
    return parts.join(' ');
  }

  enqueueLocal(req, sink) {
    const channelId = String(req.channelId || 'chat-1');
    const existing = this.channels.get(channelId);
    if (!existing) {
      this.registerChannel(channelId, { label: req.label || channelId, isRemote: !!req.isRemote }, req.isRemote ? null : sink);
    } else {
      existing.lastPrompt = String(req.text || '').slice(0, 120);
      existing.updatedAt = Date.now();
    }

    return new Promise((resolve, reject) => {
      const item = {
        ...req,
        channelId,
        sink,
        resolve,
        reject,
        enqueuedAt: Date.now(),
      };
      this.queue.push(item);
      if (this.activeItem) {
        const ch = this.channels.get(channelId);
        if (ch) ch.status = 'queued';
        const pos = this.queue.length;
        if (sink && typeof sink.post === 'function') {
          sink.post({
            type: 'note',
            text: `Mensagem enviada ao orquestrador único do projeto (${pos === 1 ? '1 turno na frente' : `${pos} turnos na frente`}).`,
          });
        }
        this.notifyState();
      } else {
        this.drainQueue();
      }
    });
  }

  async drainQueue() {
    if (this.activeItem || !this.queue.length || this.disposed) return;
    const item = this.queue.shift();
    this.activeItem = item;
    const ch = this.channels.get(item.channelId);
    if (ch) {
      ch.status = 'running';
      ch.updatedAt = Date.now();
    }
    this.notifyState();
    try {
      if (typeof this.executor !== 'function') throw new Error('Executor do orquestrador não configurado.');
      const contextNote = this.channels.size > 1 || item.isRemote ? this.buildChannelContextNote(item.channelId) : '';
      const result = await this.executor(item, item.sink, contextNote);
      item.resolve(result);
    } catch (e) {
      item.reject(e);
    } finally {
      if (this.activeItem === item) this.activeItem = null;
      const doneCh = this.channels.get(item.channelId);
      if (doneCh) {
        const stillQueued = this.queue.some((q) => q.channelId === item.channelId);
        doneCh.status = stillQueued ? 'queued' : 'idle';
        doneCh.updatedAt = Date.now();
      }
      this.notifyState();
      if (this.queue.length && !this.disposed) {
        setImmediate(() => this.drainQueue());
      }
    }
  }

  async dispatch(req, sink) {
    if (this.role === 'host' && this.server) {
      return this.enqueueLocal(req, sink);
    }
    const role = await this.ensureRole();
    if (role === 'host') {
      return this.enqueueLocal(req, sink);
    }
    const ch = this.channels.get(req.channelId);
    if (ch) {
      ch.status = 'running';
      ch.lastPrompt = String(req.text || '').slice(0, 120);
      ch.updatedAt = Date.now();
    }
    this.notifyState();
    try {
      const res = await requestNdjsonStream(
        `${this.remoteHost.url}/dispatch`,
        this.remoteHost.token,
        {
          channelId: req.channelId,
          label: req.label || req.channelId,
          windowPid: process.pid,
          text: req.text,
          attach: !!req.attach,
          labelTag: req.labelTag || null,
          images: req.images || [],
        },
        (evt) => {
          if (sink && typeof sink.post === 'function') sink.post(evt);
        }
      );
      if (res && res.ok === false) throw new Error(res.error || 'Erro no orquestrador do projeto.');
      return res && res.result;
    } catch (e) {
      const connLost = e && (e.code === 'ECONNREFUSED' || e.code === 'ECONNRESET' || e.code === 'ETIMEDOUT' || e.code === 'EPIPE');
      if (connLost) {
        this.remoteHost = null;
        this.role = 'none';
        try {
          if (fs.existsSync(this.registryFile)) fs.unlinkSync(this.registryFile);
        } catch {}
        await this.startHost();
        if (sink && typeof sink.post === 'function') {
          sink.post({ type: 'note', text: 'A outra janela fechou; esta janela assumiu como orquestrador único do projeto.' });
        }
        return this.enqueueLocal(req, sink);
      }
      throw e;
    } finally {
      const doneCh = this.channels.get(req.channelId);
      if (doneCh) {
        doneCh.status = 'idle';
        doneCh.updatedAt = Date.now();
      }
      this.notifyState();
    }
  }

  cancelChannelLocal(channelId) {
    const id = String(channelId || '');
    const before = this.queue.length;
    this.queue = this.queue.filter((item) => {
      if (item.channelId !== id) return true;
      item.resolve({ stopReason: 'cancelled' });
      return false;
    });
    if (this.queue.length !== before) {
      const ch = this.channels.get(id);
      if (ch && (!this.activeItem || this.activeItem.channelId !== id)) ch.status = 'idle';
      this.notifyState();
      return true;
    }
    if (this.activeItem && this.activeItem.channelId === id) {
      if (typeof this.onCancelActive === 'function') this.onCancelActive();
      return true;
    }
    return false;
  }

  async cancelChannel(channelId) {
    if (this.role === 'client' && this.remoteHost) {
      try {
        await requestJson(`${this.remoteHost.url}/cancel`, this.remoteHost.token, 'POST', { channelId });
        return true;
      } catch {
        return false;
      }
    }
    return this.cancelChannelLocal(channelId);
  }

  async answerRemotePermission(reqId, optionId) {
    if (this.role === 'client' && this.remoteHost) {
      await requestJson(`${this.remoteHost.url}/permission`, this.remoteHost.token, 'POST', { reqId, optionId });
      return true;
    }
    if (this.onAnswerPermission) {
      this.onAnswerPermission(reqId, optionId);
      return true;
    }
    return false;
  }

  notifyChannel(channelId, message) {
    const id = String(channelId || '').trim();
    const text = String(message || '').trim();
    if (!id || !text) return false;
    const localSink = this.localSinks.get(id);
    if (localSink && typeof localSink.post === 'function') {
      localSink.post({ type: 'note', text });
      return true;
    }
    const remoteWrite = this.remoteEventStreams.get(id);
    if (remoteWrite) {
      remoteWrite({ type: 'note', text });
      return true;
    }
    return false;
  }

  async fetchSnapshot() {
    if (this.role === 'client' && this.remoteHost) {
      try {
        const remote = await requestJson(`${this.remoteHost.url}/channels`, this.remoteHost.token, 'GET', undefined, 1500);
        if (remote && remote.ok) {
          return {
            ...remote,
            role: 'client',
            hostPid: this.remoteHost.pid,
          };
        }
      } catch {}
    }
    return this.snapshot();
  }

  snapshot() {
    return {
      role: this.role,
      projectKey: this.key,
      projectName: this.projectName,
      cwd: this.cwd,
      hostPid: this.role === 'client' && this.remoteHost ? this.remoteHost.pid : process.pid,
      activeChannelId: this.activeItem ? this.activeItem.channelId : null,
      queueLength: this.queue.length,
      channels: [...this.channels.values()].sort((a, b) => a.channelId.localeCompare(b.channelId)),
    };
  }

  dispose() {
    this.disposed = true;
    if (this.role === 'client' && this.remoteHost) {
      for (const ch of this.channels.values()) {
        if (!ch.isRemote) {
          requestJson(`${this.remoteHost.url}/channels/unregister`, this.remoteHost.token, 'POST', { channelId: ch.channelId }).catch(() => {});
        }
      }
    }
    this.queue.forEach((item) => item.reject(new Error('Orquestrador do projeto encerrado.')));
    this.queue = [];
    this.activeItem = null;
    if (this.server) {
      try {
        this.server.close();
      } catch {}
      this.server = null;
    }
    if (this.role === 'host') {
      try {
        const cur = readJsonSafe(this.registryFile);
        if (cur && cur.instanceId === this.instanceId) fs.unlinkSync(this.registryFile);
      } catch {}
    }
    this.role = 'none';
    this.remoteHost = null;
  }
}

module.exports = {
  ProjectOrchestrator,
  projectKey,
  normProjectPath,
  isPidAlive,
};

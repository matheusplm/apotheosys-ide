'use strict';
// Cliente do worker do índice. Conecta no worker do perfil e, se não houver um, inicia o worker
// desanexado com o próprio runtime da IDE (ELECTRON_RUN_AS_NODE), para ele sobreviver ao fechamento
// da janela que o iniciou enquanto outra janela ainda usa o índice.
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { PROTOCOL, infoFile, ensureDataDir } = require('./paths');

const WORKER = path.join(__dirname, 'worker.js');
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function readInfo(dataDir) {
  try {
    return JSON.parse(fs.readFileSync(infoFile(dataDir), 'utf8'));
  } catch {
    return null;
  }
}

class IndexClient {
  constructor({ dataDir, runtimeDir = null, execPath = process.env.APOTHEOSYS_INDEX_RUNTIME || process.execPath, version = '0', spawnWorker = true, log = () => {} }) {
    this.dataDir = dataDir;
    this.runtimeDir = runtimeDir;
    this.execPath = execPath;
    this.version = version;
    this.spawnWorker = spawnWorker;
    this.log = log;
    this.socket = null;
    this.connecting = null;
    this.pending = new Map();
    this.seq = 0;
    this.lastSpawn = 0;
    this.disposed = false;
    this.onDisconnect = null;
  }

  async connect() {
    if (this.socket && !this.socket.destroyed) return;
    if (this.disposed) throw new Error('cliente do índice encerrado');
    if (!this.connecting) this.connecting = this.establish().finally(() => { this.connecting = null; });
    await this.connecting;
  }

  async establish() {
    const first = await this.tryInfo();
    if (this.disposed) throw new Error('cliente do índice encerrado');
    if (first) return;
    if (!this.spawnWorker) throw new Error('o índice não está em execução');
    // dois clientes podem iniciar o worker ao mesmo tempo: só um consegue o canal, o outro sai.
    // Worker registrado que morreu (fechamento abrupto) não segura o próximo início.
    const info = readInfo(this.dataDir);
    const dead = info && !alive(info.pid);
    if (Date.now() - this.lastSpawn > 5000 || dead || this.childExited) {
      this.lastSpawn = Date.now();
      this.startWorker();
    }
    for (let waited = 0; waited < 15000; waited += 150) {
      await sleep(150);
      if (this.disposed) throw new Error('cliente do índice encerrado');
      if (await this.tryInfo()) return;
    }
    throw new Error('o worker do índice não respondeu');
  }

  startWorker() {
    ensureDataDir(this.dataDir);
    const args = [WORKER, '--data', this.dataDir, '--version', String(this.version)];
    if (this.runtimeDir) args.push('--runtime', this.runtimeDir);
    const child = spawn(this.execPath, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    this.childExited = false;
    child.on('error', (error) => this.log(`não consegui iniciar o worker: ${error.message}`));
    child.on('exit', () => { this.childExited = true; });
    child.unref();
    this.log(`worker iniciado (pid ${child.pid})`);
  }

  async tryInfo() {
    const info = readInfo(this.dataDir);
    if (!info?.endpoint || !info.token) return false;
    try {
      await this.open(info);
      return true;
    } catch {
      return false;
    }
  }

  open(info) {
    return new Promise((resolve, reject) => {
      const socket = net.connect(info.endpoint);
      let buffer = '';
      let settled = false;
      const fail = (error) => {
        if (!settled) { settled = true; reject(error); }
      };
      socket.setEncoding('utf8');
      socket.once('error', fail);
      socket.on('connect', () => {
        if (this.disposed) {
          socket.destroy();
          return fail(new Error('cliente do índice encerrado'));
        }
        this.socket = socket;
        this.request('hello', { token: info.token, protocol: PROTOCOL }, 4000).then((hello) => {
          settled = true;
          socket.off('error', fail);
          socket.on('error', () => {});
          this.worker = hello;
          // worker de outra versão do protocolo (IDE atualizada): pede para sair e inicia o novo
          if (hello && hello.protocol !== PROTOCOL) {
            this.request('shutdown', {}, 2000).catch(() => {}).finally(() => socket.destroy());
            return reject(new Error('worker de outra versão'));
          }
          resolve(hello);
        }, (error) => {
          socket.destroy();
          fail(error);
        });
      });
      socket.on('data', (chunk) => {
        buffer += chunk;
        let nl;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          let msg;
          try { msg = JSON.parse(line); } catch { continue; }
          const waiting = this.pending.get(msg.id);
          if (!waiting) continue;
          this.pending.delete(msg.id);
          clearTimeout(waiting.timer);
          if (msg.error) waiting.reject(new Error(msg.error));
          else waiting.resolve(msg.result);
        }
      });
      socket.on('close', () => {
        if (this.socket === socket) this.socket = null;
        for (const [id, waiting] of this.pending) {
          clearTimeout(waiting.timer);
          waiting.reject(new Error('conexão com o índice encerrada'));
          this.pending.delete(id);
        }
        fail(new Error('conexão recusada'));
        if (settled && !this.disposed) this.onDisconnect?.();
      });
    });
  }

  request(method, params = {}, timeoutMs = 10000) {
    const socket = this.socket;
    if (!socket || socket.destroyed) return Promise.reject(new Error('índice desconectado'));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`o índice demorou mais de ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      socket.write(JSON.stringify({ id, method, params }) + '\n');
    });
  }

  async call(method, params, timeoutMs) {
    await this.connect();
    return this.request(method, params, timeoutMs);
  }

  dispose() {
    this.disposed = true;
    this.socket?.destroy();
    this.socket = null;
  }
}

module.exports = { IndexClient, readInfo, alive };

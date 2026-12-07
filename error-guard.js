'use strict';
// Rede de segurança do host da extensão: erro que escapou de um try/catch (promessa rejeitada sem
// tratamento) vai para o log da Apotheosys e vira um aviso no chat, em vez de sumir em silêncio e
// deixar o chat parado sem explicação. Só olha os erros desta extensão: o host é dividido com outras.

const norm = (s) => String(s || '').replace(/\\/g, '/').toLowerCase();

function isOurs(err, extensionPath) {
  const stack = norm(err && (err.stack || err.message || err));
  const root = norm(extensionPath).replace(/\/+$/, '');
  return !!root && stack.includes(root + '/');
}

function describe(err) {
  const msg = (err && err.message) || String(err);
  const where = String((err && err.stack) || '')
    .split('\n')
    .slice(1, 4)
    .map((l) => l.trim())
    .join(' | ');
  return where ? `${msg} (${where})` : msg;
}

function installErrorGuard({ extensionPath, log, notify, proc = process, now = Date.now, quietMs = 60000 }) {
  let lastNotice = -Infinity;
  let count = 0;
  const handle = (kind) => (err) => {
    if (!isOurs(err, extensionPath)) return;
    count++;
    if (count > 200) return;
    try {
      log(`[erro inesperado] ${kind}: ${describe(err)}`);
    } catch {}
    if (now() - lastNotice < quietMs) return;
    lastNotice = now();
    try {
      notify((err && err.message) || String(err));
    } catch {}
  };
  const onRejection = handle('promessa sem tratamento');
  const onException = handle('exceção');
  proc.on('unhandledRejection', onRejection);
  // "Monitor" só observa: não muda o que o host faz com a exceção
  proc.on('uncaughtExceptionMonitor', onException);
  return {
    dispose() {
      proc.removeListener('unhandledRejection', onRejection);
      proc.removeListener('uncaughtExceptionMonitor', onException);
    },
  };
}

module.exports = { installErrorGuard, isOurs, describe };

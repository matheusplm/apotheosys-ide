import { spawn } from "node:child_process";
import { mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { serve, text, accessLevel, readNativeBridgeFile, windowScopedWs } from "./lib/server.mjs";
import { Cdp, wsConnect, findChrome, userDataDir, readActivePort, KEYS, snapshotScript, locateScript } from "./lib/cdp.mjs";

const READ_ONLY = new Set(["browser_status", "browser_tabs", "browser_snapshot", "browser_screenshot"]);
// teto do texto devolvido à IA (eval, textos de página); relido em todo turno seguinte
const MAX_TEXT = 20000;
const CHAT_CREDENTIALS = process.env.APO_CHAT_CREDENTIALS === "1";

const target = {
  type: "object",
  properties: {
    ref: { type: "string", description: "Número do elemento visto em browser_snapshot, ex.: 12." },
    selector: { type: "string", description: "Seletor CSS (alternativa ao ref)." },
    text: { type: "string", description: "Texto visível do elemento (alternativa ao ref)." },
    tabId: { type: "string", description: "Aba alvo (padrão: a aba ativa)." },
  },
};

const TOOLS = [
  {
    name: "browser_status",
    description: "Conecta ao Chrome da Apotheosys (abre se precisar, com perfil próprio que guarda os logins) e diz o navegador, a aba ativa e as abas abertas.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "browser_tabs",
    description: "Lista as abas abertas no Chrome conectado, marcando a aba ativa.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "browser_new_tab",
    description: "Abre uma aba nova no Chrome (opcionalmente já numa URL), traz para frente e passa a ser a aba ativa.",
    inputSchema: { type: "object", properties: { url: { type: "string", description: "URL a abrir (padrão: about:blank)." } } },
  },
  {
    name: "browser_select_tab",
    description: "Troca a aba ativa e traz ela para frente.",
    inputSchema: { type: "object", properties: { tabId: { type: "string" } }, required: ["tabId"] },
  },
  {
    name: "browser_close_tab",
    description: "Fecha uma aba (padrão: a aba ativa).",
    inputSchema: { type: "object", properties: { tabId: { type: "string" } } },
  },
  {
    name: "browser_navigate",
    description: "Navega a aba para uma URL e espera carregar. Use url \"back\", \"forward\" ou \"reload\" para histórico e recarregar.",
    inputSchema: { type: "object", properties: { url: { type: "string" }, tabId: { type: "string" } }, required: ["url"] },
  },
  {
    name: "browser_snapshot",
    description: "Lê a página: título, URL, texto visível e a lista numerada de elementos clicáveis e campos ([n]). Use os números em browser_click e browser_type.",
    inputSchema: { type: "object", properties: { tabId: { type: "string" }, maxChars: { type: "number", description: "Limite do texto da página (padrão 8000; peça mais só se precisar)." } } },
  },
  {
    name: "browser_screenshot",
    description: "Tira um print da aba (só a área visível ou a página inteira).",
    inputSchema: { type: "object", properties: { tabId: { type: "string" }, fullPage: { type: "boolean" } } },
  },
  {
    name: "browser_click",
    description: "Clica de verdade (mouse) num elemento por ref, seletor CSS ou texto visível.",
    inputSchema: target,
  },
  {
    name: "browser_type",
    description: "Digita num campo (por ref, seletor ou texto). clear apaga o que já tinha; submit aperta Enter no final.",
    inputSchema: {
      type: "object",
      properties: { ...target.properties, value: { type: "string", description: "Texto a digitar." }, clear: { type: "boolean" }, submit: { type: "boolean" } },
      required: ["value"],
    },
  },
  {
    name: "browser_press_key",
    description: `Aperta uma tecla na aba ativa: ${Object.keys(KEYS).join(", ")} ou um caractere.`,
    inputSchema: { type: "object", properties: { key: { type: "string" }, tabId: { type: "string" } }, required: ["key"] },
  },
  {
    name: "browser_scroll",
    description: "Rola a página para cima, para baixo, para o topo ou para o fim.",
    inputSchema: { type: "object", properties: { direction: { type: "string", enum: ["up", "down", "top", "bottom"] }, amount: { type: "number", description: "Pixels (padrão: uma tela)." }, tabId: { type: "string" } } },
  },
  {
    name: "browser_wait",
    description: "Espera um texto ou seletor aparecer na página (ou só espera alguns segundos).",
    inputSchema: { type: "object", properties: { text: { type: "string" }, selector: { type: "string" }, seconds: { type: "number", description: "Tempo máximo (padrão 10)." }, tabId: { type: "string" } } },
  },
  {
    name: "browser_upload",
    description:
      "Anexa arquivo(s) do computador num campo de upload da página (ex.: o .apk/.aab no Play Console, um .zip na AWS). Aponte o campo ou o botão de enviar por ref, seletor ou texto; serve também para campo escondido atrás de botão ou área de arrastar. Sem alvo, usa o único campo de arquivo da página.",
    inputSchema: {
      type: "object",
      properties: { ...target.properties, files: { type: "array", items: { type: "string" }, description: "Caminhos dos arquivos (absolutos ou relativos à pasta do projeto)." } },
      required: ["files"],
    },
  },
  {
    name: "browser_highlight",
    description:
      "Mostra ao usuário onde mexer: destaca o elemento com uma borda e um balão de texto (ex.: \"Cole aqui a Access Key\"), sem clicar. Use quando for guiar o usuário em vez de fazer sozinho. clear: true remove o destaque.",
    inputSchema: { type: "object", properties: { ...target.properties, message: { type: "string", description: "Texto do balão." }, clear: { type: "boolean" } } },
  },
  {
    name: "browser_handoff",
    description:
      "Passa a vez ao usuário e espera: traz a aba para frente, mostra uma faixa no topo da página com o que ele precisa fazer (digitar senha, código 2FA, credenciais, aprovar um pagamento, resolver captcha) e um botão \"Pronto, pode continuar\". Volta quando ele clicar no botão, quando o texto/seletor/URL esperado aparecer ou no tempo limite. " +
      (CHAT_CREDENTIALS ? "Credenciais pelo chat estão permitidas: login no destino autorizado com dados fornecidos pelo usuário pode usar browser_type, sem handoff obrigatório. Use handoff quando faltar intervenção do usuário, para CAPTCHA ou alteração de credenciais." : "Use SEMPRE para senhas, chaves secretas e 2FA: nunca peça a senha no chat nem digite credenciais."),
    inputSchema: {
      type: "object",
      properties: {
        message: { type: "string", description: "O que o usuário deve fazer, em uma ou duas frases." },
        untilText: { type: "string", description: "Continua sozinho quando este texto aparecer na página." },
        untilSelector: { type: "string", description: "Continua sozinho quando este seletor existir." },
        untilUrl: { type: "string", description: "Continua sozinho quando a URL contiver este trecho." },
        minutes: { type: "number", description: "Tempo máximo de espera (padrão 10, máximo 30)." },
        tabId: { type: "string" },
      },
      required: ["message"],
    },
  },
  {
    name: "browser_eval",
    description: "Roda JavaScript na página e devolve o resultado em JSON (aceita Promise).",
    inputSchema: { type: "object", properties: { expression: { type: "string" }, tabId: { type: "string" } }, required: ["expression"] },
  },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function browserBase() {
  if (process.env.APO_BROWSER_URL) return process.env.APO_BROWSER_URL.replace(/\/+$/, "");
  if (process.env.APO_BROWSER_MODE === "ide") {
    const bridge = readNativeBridgeFile();
    if (bridge) return `${bridge.url.replace(/\/+$/, "")}/cdp/${bridge.token}`;
    return "";
  }
  const port = Number(process.env.APO_BROWSER_PORT) || 9333;
  return `http://127.0.0.1:${port}`;
}

async function version(base) {
  try {
    const res = await fetch(`${base}/json/version`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

function launch(base) {
  const exe = findChrome();
  if (!exe) throw new Error("Não achei Chrome, Edge, Chromium ou Brave instalados. Defina apotheosys.browser.chromePath.");
  const port = new URL(base).port || "9333";
  const profile = process.env.APO_BROWSER_PROFILE || join(homedir(), ".apotheosys", "chrome-profile");
  mkdirSync(profile, { recursive: true });
  const child = spawn(exe, [`--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "about:blank"], {
    detached: true,
    stdio: "ignore",
    windowsHide: false,
  });
  child.on("error", () => {});
  child.unref();
  return exe;
}

const state = { cdp: null, info: null, exe: null, sessions: new Map(), active: null, connecting: null };

const USER_WAIT_MS = 90000;

async function tryUserChrome(dir) {
  const active = readActivePort(dir);
  if (!active) return null;
  try {
    return await wsConnect(`ws://127.0.0.1:${active.port}${active.path}`, 60000);
  } catch {
    return null;
  }
}

async function connectUserChrome() {
  const exe = findChrome();
  if (!exe) throw new Error("Não achei Chrome, Edge ou Brave instalados. Defina apotheosys.browser.chromePath.");
  const dir = userDataDir(exe);
  let ws = await tryUserChrome(dir);
  if (!ws) {
    const child = spawn(exe, ["chrome://inspect/#remote-debugging"], { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
    const until = Date.now() + USER_WAIT_MS;
    while (!ws && Date.now() < until) {
      await sleep(1000);
      ws = await tryUserChrome(dir);
    }
    if (!ws)
      throw new Error(
        "Abri chrome://inspect/#remote-debugging no seu Chrome. Ligue \"Permitir depuração remota\" (é só uma vez), clique em Permitir quando o Chrome perguntar e peça de novo."
      );
  }
  return { ws, info: { Browser: "Seu Chrome (perfil pessoal, com os seus logins)" } };
}

async function connect() {
  if (state.cdp && !state.cdp.closed) return state.cdp;
  if (state.connecting) return state.connecting;
  state.connecting = (async () => {
    let ws;
    let info;
    if (!process.env.APO_BROWSER_URL && process.env.APO_BROWSER_MODE === "user") {
      ({ ws, info } = await connectUserChrome());
    } else {
      const base = browserBase();
      if (!base) {
        throw new Error("Não consegui localizar a ponte da Apotheosys IDE. Reinicie a janela ou mude apotheosys.browser.target para chrome.");
      }
      info = await version(base);
      if (!info) {
        if (process.env.APO_BROWSER_MODE === "ide") {
          throw new Error("Não consegui falar com o navegador integrado da Apotheosys IDE.");
        }
        if (process.env.APO_BROWSER_URL) throw new Error(`Não consegui falar com o navegador em ${base}.`);
        state.exe = launch(base);
        for (let i = 0; i < 40 && !info; i++) {
          await sleep(250);
          info = await version(base);
        }
        if (!info) throw new Error("Abri o navegador, mas a porta de depuração não respondeu. Se ele já estava aberto com o mesmo perfil, feche e tente de novo.");
      }
      // no navegador integrado, as abas ficam presas à janela da IDE dona destes agentes
      ws = await wsConnect(process.env.APO_BROWSER_MODE === "ide" && !process.env.APO_BROWSER_URL ? windowScopedWs(info.webSocketDebuggerUrl) : info.webSocketDebuggerUrl);
    }
    const cdp = new Cdp(ws);
    cdp.on("event", (msg) => {
      if (msg.method === "Target.detachedFromTarget") {
        for (const [tid, sid] of state.sessions) if (sid === msg.params.sessionId) state.sessions.delete(tid);
      } else if (msg.method === "Target.targetDestroyed") {
        state.sessions.delete(msg.params.targetId);
        if (state.active === msg.params.targetId) state.active = null;
      }
    });
    cdp.on("close", () => {
      state.cdp = null;
      state.sessions.clear();
      state.active = null;
    });
    await cdp.send("Target.setDiscoverTargets", { discover: true }).catch(() => {});
    state.cdp = cdp;
    state.info = info;
    return cdp;
  })();
  try {
    return await state.connecting;
  } finally {
    state.connecting = null;
  }
}

async function pages() {
  const cdp = await connect();
  const { targetInfos = [] } = await cdp.send("Target.getTargets");
  return targetInfos.filter((t) => t.type === "page" && !/^(devtools|chrome-extension):/.test(t.url));
}

async function newTab(url) {
  const cdp = await connect();
  const { targetId } = await cdp.send("Target.createTarget", { url: url || "about:blank" });
  state.active = targetId;
  await cdp.send("Target.activateTarget", { targetId }).catch(() => {});
  return targetId;
}

async function resolveTab(tabId) {
  const list = await pages();
  if (tabId) {
    const t = list.find((p) => p.targetId === tabId || p.targetId.startsWith(String(tabId)));
    if (!t) throw new Error(`Aba "${tabId}" não existe mais. Veja browser_tabs.`);
    return t.targetId;
  }
  if (state.active && list.some((p) => p.targetId === state.active)) return state.active;
  if (list.length) {
    state.active = list[0].targetId;
    return state.active;
  }
  return newTab();
}

async function session(tabId) {
  const cdp = await connect();
  const targetId = await resolveTab(tabId);
  let sid = state.sessions.get(targetId);
  if (!sid) {
    const r = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    sid = r.sessionId;
    state.sessions.set(targetId, sid);
    await cdp.send("Page.enable", {}, sid).catch(() => {});
  }
  return { cdp, sid, targetId };
}

async function evaluate(s, expression, timeoutMs = 30000) {
  const r = await s.cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true }, s.sid, timeoutMs);
  if (r.exceptionDetails) {
    const ex = r.exceptionDetails;
    throw new Error((ex.exception && (ex.exception.description || ex.exception.value)) || ex.text || "Erro no JavaScript da página.");
  }
  return r.result ? r.result.value : undefined;
}

async function waitLoad(s, timeoutMs = 20000) {
  const until = Date.now() + timeoutMs;
  await sleep(250);
  while (Date.now() < until) {
    try {
      const st = await evaluate(s, "document.readyState", 3000);
      if (st === "complete") return true;
    } catch {}
    await sleep(250);
  }
  return false;
}

const short = (t) => ({ tabId: t.targetId.slice(0, 8), title: t.title, url: t.url, active: t.targetId === state.active });

async function tabsSummary() {
  const list = await pages();
  return list.map(short);
}

async function locate(s, a) {
  if (a.ref == null && !a.selector && !a.text) throw new Error("Informe ref, selector ou text.");
  const r = await evaluate(s, locateScript(a));
  if (!r || !r.ok) throw new Error("Não achei esse elemento. Rode browser_snapshot de novo para ver os números atuais.");
  return r;
}

async function mouseClick(s, x, y) {
  const base = { x, y, button: "left", clickCount: 1 };
  await s.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, s.sid);
  await s.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", ...base }, s.sid);
  await s.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...base }, s.sid);
}

async function pressKey(s, key) {
  const k = KEYS[key] || KEYS[String(key).charAt(0).toUpperCase() + String(key).slice(1)];
  if (!k) {
    if (String(key).length === 1) return s.cdp.send("Input.insertText", { text: String(key) }, s.sid);
    throw new Error(`Tecla desconhecida: ${key}.`);
  }
  const ev = { key: k.key, code: k.code, windowsVirtualKeyCode: k.keyCode, nativeVirtualKeyCode: k.keyCode };
  await s.cdp.send("Input.dispatchKeyEvent", { type: k.text ? "keyDown" : "rawKeyDown", ...ev, ...(k.text ? { text: k.text, unmodifiedText: k.text } : {}) }, s.sid);
  await s.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...ev }, s.sid);
}

// ---------- upload, destaque e passagem de vez ao usuário ----------

function resolveFiles(list) {
  const files = (Array.isArray(list) ? list : [list]).filter((f) => typeof f === "string" && f.trim());
  if (!files.length) throw new Error("Informe ao menos um arquivo em files.");
  return files.map((f) => {
    const full = resolvePath(process.cwd(), f.trim());
    let st;
    try {
      st = statSync(full);
    } catch {
      throw new Error(`Arquivo não encontrado: ${full}`);
    }
    if (!st.isFile()) throw new Error(`Não é um arquivo: ${full}`);
    return { path: full, size: st.size };
  });
}

// acha o <input type=file> ligado ao elemento localizado (ele mesmo, um filho, o label, o form) ou o único da página
const FILE_INPUT_SCRIPT = `(() => {
  const isFile = (e) => e && e.tagName === 'INPUT' && String(e.type).toLowerCase() === 'file';
  const all = [...document.querySelectorAll('input[type=file]')];
  const el = window.__apoLast && window.__apoLast.isConnected ? window.__apoLast : null;
  if (!el) return all.length === 1 ? all[0] : null;
  if (isFile(el)) return el;
  const inside = el.querySelector && el.querySelector('input[type=file]');
  if (inside) return inside;
  if (el.control && isFile(el.control)) return el.control;
  for (let p = el.parentElement, i = 0; p && i < 4; p = p.parentElement, i++) {
    const near = p.querySelectorAll('input[type=file]');
    if (near.length === 1) return near[0];
  }
  return null;
})()`;

function onceEvent(cdp, method, sid, timeoutMs) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      cdp.off("event", fn);
      resolve(null);
    }, timeoutMs);
    const fn = (msg) => {
      if (msg.method !== method || (sid && msg.sessionId && msg.sessionId !== sid)) return;
      clearTimeout(timer);
      cdp.off("event", fn);
      resolve(msg.params || {});
    };
    cdp.on("event", fn);
  });
}

async function upload(s, a) {
  const files = resolveFiles(a.files);
  const paths = files.map((f) => f.path);
  const hasTarget = a.ref != null || a.selector || a.text;
  if (hasTarget) await locate(s, a);
  else await evaluate(s, "window.__apoLast = null");
  const r = await s.cdp.send("Runtime.evaluate", { expression: FILE_INPUT_SCRIPT, returnByValue: false }, s.sid);
  const objectId = r && r.result && r.result.subtype !== "null" ? r.result.objectId : null;
  let via = "campo de arquivo";
  if (objectId) {
    await s.cdp.send("DOM.setFileInputFiles", { files: paths, objectId }, s.sid);
  } else {
    if (!hasTarget) throw new Error("Não achei um campo de arquivo único na página. Aponte o botão ou a área de upload por ref, selector ou text.");
    // botão que abre o seletor de arquivos do sistema: intercepta o diálogo e entrega os arquivos direto
    await s.cdp.send("Page.setInterceptFileChooserDialog", { enabled: true }, s.sid);
    try {
      const opened = onceEvent(s.cdp, "Page.fileChooserOpened", s.sid, 8000);
      const el = await locate(s, a);
      await mouseClick(s, el.x, el.y);
      const ev = await opened;
      if (!ev || !ev.backendNodeId) throw new Error("Cliquei no alvo, mas nenhum seletor de arquivos abriu. Rode browser_snapshot e aponte o botão de enviar arquivo.");
      await s.cdp.send("DOM.setFileInputFiles", { files: paths, backendNodeId: ev.backendNodeId }, s.sid);
      via = "seletor de arquivos";
    } finally {
      await s.cdp.send("Page.setInterceptFileChooserDialog", { enabled: false }, s.sid).catch(() => {});
    }
  }
  await sleep(500);
  return { anexado: files.map((f) => `${f.path} (${Math.round(f.size / 1024)} KB)`), via, dica: "Confira com browser_snapshot se a página aceitou (barra de progresso, nome do arquivo)." };
}

const HL_STYLE = {
  box: "position:fixed;border:3px solid #8b5cf6;border-radius:8px;box-shadow:0 0 0 4000px rgba(0,0,0,.18),0 0 14px 2px #8b5cf6;pointer-events:none;transition:all .12s",
  tip: "position:fixed;max-width:340px;background:#8b5cf6;color:#fff;font:600 13px/1.45 system-ui,-apple-system,Segoe UI,sans-serif;padding:9px 12px;border-radius:9px;box-shadow:0 6px 18px rgba(0,0,0,.3);pointer-events:none;white-space:pre-wrap",
};

function highlightScript(message, clear) {
  return `(() => {
  if (window.__apoHlStop) window.__apoHlStop();
  if (${clear ? "true" : "false"}) return { ok: true };
  const el = window.__apoLast;
  if (!el || !el.isConnected) return { ok: false };
  const root = document.createElement('div');
  root.id = '__apo_hl';
  root.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483646';
  const box = document.createElement('div');
  box.style.cssText = ${JSON.stringify(HL_STYLE.box)};
  root.append(box);
  const msg = ${JSON.stringify(String(message || ""))};
  let tip = null;
  if (msg) { tip = document.createElement('div'); tip.textContent = msg; tip.style.cssText = ${JSON.stringify(HL_STYLE.tip)}; root.append(tip); }
  document.documentElement.append(root);
  const place = () => {
    if (!el.isConnected) return window.__apoHlStop && window.__apoHlStop();
    const r = el.getBoundingClientRect();
    Object.assign(box.style, { left: r.left - 5 + 'px', top: r.top - 5 + 'px', width: r.width + 10 + 'px', height: r.height + 10 + 'px' });
    if (!tip) return;
    const below = r.bottom + 14 + tip.offsetHeight < innerHeight;
    tip.style.left = Math.max(8, Math.min(r.left, innerWidth - tip.offsetWidth - 8)) + 'px';
    tip.style.top = (below ? r.bottom + 14 : Math.max(8, r.top - tip.offsetHeight - 14)) + 'px';
  };
  place();
  const iv = setInterval(place, 400);
  addEventListener('scroll', place, true);
  addEventListener('resize', place);
  window.__apoHlStop = () => {
    clearInterval(iv);
    removeEventListener('scroll', place, true);
    removeEventListener('resize', place);
    root.remove();
    window.__apoHlStop = null;
  };
  return { ok: true };
})()`;
}

// faixa no topo da página; reaparece se a página navegar (login costuma redirecionar)
function handoffScript(token, message, until) {
  return `(() => {
  const token = ${JSON.stringify(token)};
  if (window.__apoHandoffDone === token) return { done: true };
  let bar = document.getElementById('__apo_handoff');
  if (!bar || bar.dataset.token !== token) {
    if (bar) bar.remove();
    bar = document.createElement('div');
    bar.id = '__apo_handoff';
    bar.dataset.token = token;
    bar.style.cssText = 'position:fixed;left:50%;top:12px;transform:translateX(-50%);z-index:2147483647;display:flex;gap:12px;align-items:center;max-width:min(760px,94vw);background:#1f1530;color:#fff;border:2px solid #8b5cf6;border-radius:12px;padding:10px 12px 10px 16px;box-shadow:0 10px 30px rgba(0,0,0,.35);font:500 14px/1.45 system-ui,-apple-system,Segoe UI,sans-serif';
    const txt = document.createElement('div');
    txt.innerHTML = '<b style="color:#c4b5fd">Sua vez</b> · ';
    txt.append(document.createTextNode(${JSON.stringify(String(message || ""))}));
    const btn = document.createElement('button');
    btn.textContent = 'Pronto, pode continuar';
    btn.style.cssText = 'flex:none;cursor:pointer;background:#8b5cf6;color:#fff;border:0;border-radius:8px;padding:8px 12px;font:600 13px system-ui,sans-serif';
    btn.onclick = () => { window.__apoHandoffDone = token; bar.remove(); };
    bar.append(txt, btn);
    (document.body || document.documentElement).append(bar);
  }
  const u = ${JSON.stringify(until || {})};
  const body = document.body ? document.body.innerText.toLowerCase() : '';
  const met = (u.text && body.includes(String(u.text).toLowerCase())) || (u.selector && !!document.querySelector(u.selector)) || (u.url && location.href.includes(u.url));
  return { done: false, met: !!met, url: location.href };
})()`;
}

async function handoff(s, a, ctx) {
  const minutes = Math.max(1, Math.min(30, Number(a.minutes) || 10));
  const until = Date.now() + minutes * 60000;
  const token = `h${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const cond = { text: a.untilText || null, selector: a.untilSelector || null, url: a.untilUrl || null };
  await s.cdp.send("Target.activateTarget", { targetId: s.targetId }).catch(() => {});
  if (ctx && ctx.progress) ctx.progress(`Esperando você no navegador: ${String(a.message).slice(0, 120)}`);
  let last = null;
  while (Date.now() < until) {
    if (ctx && ctx.cancelled) return { continuou: false, motivo: "cancelado" };
    const st = await evaluate(s, handoffScript(token, a.message, cond), 5000).catch(() => null);
    if (st) last = st;
    if (st && (st.done || st.met)) {
      await evaluate(s, "(() => { const b = document.getElementById('__apo_handoff'); if (b) b.remove(); if (window.__apoHlStop) window.__apoHlStop(); })()").catch(() => {});
      const info = await evaluate(s, "({ title: document.title, url: location.href })").catch(() => ({}));
      return { continuou: true, motivo: st.done ? "o usuário clicou em Pronto" : "a condição esperada apareceu", ...info, lembrete: "Não leia nem repita senhas ou chaves que o usuário digitou." };
    }
    await sleep(700);
  }
  await evaluate(s, "(() => { const b = document.getElementById('__apo_handoff'); if (b) b.remove(); })()").catch(() => {});
  return { continuou: false, motivo: `o usuário não respondeu em ${minutes} min`, url: last && last.url, dica: "Pergunte no chat se ele ainda quer seguir antes de tentar de novo." };
}

function clip(t) {
  const sText = String(t);
  return sText.length > MAX_TEXT ? sText.slice(0, MAX_TEXT) + "\n...[truncado]" : sText;
}

async function run(name, a, ctx) {
  switch (name) {
    case "browser_status": {
      await connect();
      await resolveTab();
      const tabs = await tabsSummary();
      return { navegador: state.info && state.info.Browser, abas: tabs };
    }
    case "browser_tabs":
      return tabsSummary();
    case "browser_new_tab": {
      const id = await newTab(a.url);
      const s = await session(id);
      if (a.url) await waitLoad(s);
      return { aberta: id.slice(0, 8), abas: await tabsSummary() };
    }
    case "browser_select_tab": {
      const id = await resolveTab(a.tabId);
      state.active = id;
      const cdp = await connect();
      await cdp.send("Target.activateTarget", { targetId: id });
      return { ativa: id.slice(0, 8) };
    }
    case "browser_close_tab": {
      const id = await resolveTab(a.tabId);
      const cdp = await connect();
      await cdp.send("Target.closeTarget", { targetId: id });
      state.sessions.delete(id);
      if (state.active === id) state.active = null;
      return { fechada: id.slice(0, 8), abas: await tabsSummary() };
    }
    case "browser_navigate": {
      const s = await session(a.tabId);
      const url = String(a.url || "").trim();
      if (url === "back" || url === "forward") await evaluate(s, `history.${url}()`);
      else if (url === "reload") await s.cdp.send("Page.reload", {}, s.sid);
      else {
        const full = /^[a-z][\w+.-]*:/i.test(url) ? url : `https://${url}`;
        const r = await s.cdp.send("Page.navigate", { url: full }, s.sid);
        if (r.errorText) throw new Error(`Não abriu ${full}: ${r.errorText}`);
      }
      const loaded = await waitLoad(s);
      const info = await evaluate(s, "({ title: document.title, url: location.href })");
      return { ...info, carregou: loaded };
    }
    case "browser_snapshot": {
      const s = await session(a.tabId);
      const r = await evaluate(s, snapshotScript(a.maxChars));
      return clip(
        `# ${r.title}\n${r.url}\nrolagem: ${r.scroll}\n\n## Elementos\n${r.elements.join("\n") || "(nenhum)"}\n\n## Texto\n${r.text}${r.textTruncated ? "\n...[texto truncado, use maxChars ou role a página]" : ""}`
      );
    }
    case "browser_screenshot": {
      const s = await session(a.tabId);
      await s.cdp.send("Target.activateTarget", { targetId: s.targetId }).catch(() => {});
      const params = { format: "jpeg", quality: 70 };
      if (a.fullPage) {
        const m = await s.cdp.send("Page.getLayoutMetrics", {}, s.sid);
        const size = m.cssContentSize || m.contentSize;
        params.captureBeyondViewport = true;
        params.clip = { x: 0, y: 0, width: Math.ceil(size.width), height: Math.min(8000, Math.ceil(size.height)), scale: 1 };
      }
      const r = await s.cdp.send("Page.captureScreenshot", params, s.sid, 45000);
      const info = await evaluate(s, "document.title + ' | ' + location.href").catch(() => "");
      return { content: [{ type: "image", data: r.data, mimeType: "image/jpeg" }, { type: "text", text: String(info) }], isError: false };
    }
    case "browser_click": {
      const s = await session(a.tabId);
      const el = await locate(s, a);
      await mouseClick(s, el.x, el.y);
      await sleep(400);
      await waitLoad(s, 8000);
      const info = await evaluate(s, "({ title: document.title, url: location.href })").catch(() => ({}));
      return { clicado: `${el.tag} "${el.label}"`, ...info };
    }
    case "browser_type": {
      const s = await session(a.tabId);
      const el = await locate(s, a);
      await mouseClick(s, el.x, el.y);
      if (a.clear) {
        await evaluate(
          s,
          "(() => { const e = document.activeElement; if (!e) return; if (typeof e.select === 'function') e.select(); else if (e.isContentEditable) document.execCommand('selectAll'); })()"
        );
        if (!a.value) await pressKey(s, "Backspace");
      }
      if (a.value) await s.cdp.send("Input.insertText", { text: String(a.value) }, s.sid);
      if (a.submit) {
        await pressKey(s, "Enter");
        await sleep(400);
        await waitLoad(s, 10000);
      }
      return { digitado: `${el.tag} "${el.label}"`, enviado: !!a.submit };
    }
    case "browser_press_key": {
      const s = await session(a.tabId);
      await pressKey(s, a.key);
      return { tecla: a.key };
    }
    case "browser_scroll": {
      const s = await session(a.tabId);
      const amount = Number(a.amount) || 0;
      const dir = a.direction || "down";
      const expr =
        dir === "top"
          ? "scrollTo(0, 0)"
          : dir === "bottom"
            ? "scrollTo(0, document.documentElement.scrollHeight)"
            : `scrollBy(0, ${dir === "up" ? "-" : ""}(${amount} || innerHeight * 0.85))`;
      await evaluate(s, expr);
      return { rolagem: await evaluate(s, "Math.round(scrollY) + '/' + Math.max(0, Math.round(document.documentElement.scrollHeight - innerHeight))") };
    }
    case "browser_wait": {
      const s = await session(a.tabId);
      const until = Date.now() + Math.max(1, Math.min(120, Number(a.seconds) || 10)) * 1000;
      if (!a.text && !a.selector) {
        await sleep(until - Date.now());
        return { esperou: true };
      }
      const check = a.selector
        ? `!!document.querySelector(${JSON.stringify(a.selector)})`
        : `(document.body ? document.body.innerText : '').toLowerCase().includes(${JSON.stringify(String(a.text).toLowerCase())})`;
      while (Date.now() < until) {
        if (await evaluate(s, check).catch(() => false)) return { encontrado: true };
        await sleep(300);
      }
      return { encontrado: false };
    }
    case "browser_upload": {
      const s = await session(a.tabId);
      return upload(s, a);
    }
    case "browser_highlight": {
      const s = await session(a.tabId);
      if (a.clear) {
        await evaluate(s, highlightScript("", true));
        return { destaque: "removido" };
      }
      const el = await locate(s, a);
      const r = await evaluate(s, highlightScript(a.message, false));
      if (!r || !r.ok) throw new Error("Não consegui destacar esse elemento.");
      return { destacado: `${el.tag} "${el.label}"`, balao: a.message || null };
    }
    case "browser_handoff": {
      const s = await session(a.tabId);
      return handoff(s, a, ctx);
    }
    case "browser_eval": {
      const s = await session(a.tabId);
      const v = await evaluate(s, String(a.expression || ""), 60000);
      // o resultado de um script de página pode ser enorme: passa pelo mesmo teto das outras saídas
      if (v === undefined) return "undefined";
      return clip(typeof v === "string" ? v : JSON.stringify(v, null, 2));
    }
    default:
      throw new Error(`Ferramenta desconhecida: ${name}`);
  }
}

async function call(name, args, ctx) {
  if (accessLevel() === "plan" && !READ_ONLY.has(name)) return text(`Ação "${name}" bloqueada no modo somente planejamento (plan).`, true);
  try {
    const out = await run(name, args || {}, ctx);
    if (out && Array.isArray(out.content)) return out;
    return text(typeof out === "string" ? out : JSON.stringify(out, null, 2));
  } catch (e) {
    return text(e && e.message ? e.message : String(e), true);
  }
}

// conjunto enxuto (APO_TOOLSET=core, no Gemini e no GPT): as mais usadas + "browser_outras" para o resto
const CORE = ["browser_status", "browser_new_tab", "browser_navigate", "browser_snapshot", "browser_click", "browser_type", "browser_handoff"];

serve({ name: "apotheosys-browser", tools: TOOLS, maxConcurrent: 1, call, core: { names: CORE, dispatcher: "browser_outras" } });

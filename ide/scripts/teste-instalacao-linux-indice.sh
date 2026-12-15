#!/usr/bin/env bash
# Instalação limpa do tarball Linux numa HOME vazia e ciclo completo do índice interno:
#   1. install.sh instala sem sudo e o pacote traz modelo e runtime do índice;
#   2. a IDE abre um repositório sem configuração nenhuma e o índice começa sozinho (worker do
#      perfil, banco, busca por texto e semântica);
#   3. fechando a IDE, o worker sai sozinho e apaga o worker.json;
#   4. com a IDE aberta de novo, "install.sh --remove" encerra o worker e apaga programa e cache.
#
#   bash ide/scripts/teste-instalacao-linux-indice.sh caminho/ApotheosysIDE-linux-x64.tar.gz
#
# Precisa de sessão gráfica ou do xvfb-run, e de git.
set -uo pipefail

repo=$(cd -- "$(dirname -- "$0")/../.." && pwd)
tarball=$(realpath "$1")
work=$(mktemp -d /tmp/apo-limpa-XXXXXX)
export HOME="$work/home"
mkdir -p "$HOME"
unset XDG_CACHE_HOME XDG_DATA_HOME XDG_CONFIG_HOME
app="$HOME/.local/share/apotheosys-ide"
cache="$HOME/.cache/apotheosys/project-index"
ide_pid=""

cleanup() {
  [ -n "$ide_pid" ] && kill "$ide_pid" 2>/dev/null
  pkill -f "$work/" 2>/dev/null
  sleep 1
  pkill -9 -f "$work/" 2>/dev/null
  rm -rf "$work"
}
trap cleanup EXIT

pass=0
fail=0
check() {
  if eval "$2"; then echo "ok     $1"; pass=$((pass + 1)); else echo "FALHOU $1"; fail=$((fail + 1)); fi
}
wait_for() { # segundos, condição
  local i
  for ((i = 0; i < $1 * 2; i++)); do eval "$2" && return 0; sleep 0.5; done
  return 1
}
worker_pid() { sed -n 's/.*"pid":\([0-9][0-9]*\).*/\1/p' "$cache"/profiles/*/worker.json 2>/dev/null | head -n1; }
alive() { [ -n "${1:-}" ] && kill -0 "$1" 2>/dev/null; }
profile_dir() { ls -d "$cache"/profiles/*/ 2>/dev/null | head -n1 | sed 's:/$::'; }
has_worker() { [ -n "$(worker_pid)" ] && alive "$(worker_pid)"; }
has_db() { ls "$cache"/profiles/*/indexes/*.sqlite >/dev/null 2>&1; }
found_text() { ask_index search "{ root: '$proj', query: 'calcularFrete' }" | grep -q 'src/frete.js'; }
found_semantic() { ask_index search "{ root: '$proj', query: 'quanto custa enviar a encomenda?' }" | grep -q '"semantic":true'; }
ide_closed() { ! pgrep -f "$app/apotheosys --disable-gpu" >/dev/null; }

# cliente do índice com o runtime da própria IDE (o mesmo que o orquestrador usa)
ask_index() { # método, json de parâmetros
  ELECTRON_RUN_AS_NODE=1 "$app/apotheosys" -e "
    const { IndexClient } = require('$app/resources/app/extensions/apotheosys/lib/project-index/client.js');
    const dir = '$(profile_dir)';
    const c = new IndexClient({ dataDir: dir, spawnWorker: false });
    c.call('$1', $2, 10000).then(r => { console.log(JSON.stringify(r)); c.dispose(); }, e => { console.log(JSON.stringify({ erro: e.message })); c.dispose(); });
  " 2>/dev/null
}

launch() {
  local runner=("$app/apotheosys" --disable-gpu "$proj")
  # o Chromium não abre como root sem --no-sandbox (WSL entra como root por padrão)
  if [[ $(id -u) == 0 ]]; then runner+=(--no-sandbox); fi
  if [[ -z ${DISPLAY:-} && -z ${WAYLAND_DISPLAY:-} ]]; then runner=(xvfb-run -a "${runner[@]}"); fi
  "${runner[@]}" >"$work/ide.log" 2>&1 &
  ide_pid=$!
}

close_ide() {
  [ -n "$ide_pid" ] || return 0
  pkill -TERM -f "$app/apotheosys" 2>/dev/null
  wait_for 20 ide_closed
  pkill -9 -f "$app/apotheosys --disable-gpu" 2>/dev/null
  ide_pid=""
}

# 1. instalação
APOTHEOSYS_TARBALL="$tarball" bash "$repo/install.sh" >"$work/install.log" 2>&1
check "install.sh instala sem sudo na HOME" '[ -x "$app/bin/apotheosys" ]'
ext="$app/resources/app/extensions/apotheosys"
check "o pacote traz o modelo do índice" '[ -f "$ext/index-runtime/model/model_quantized.onnx" ] && [ -f "$ext/index-runtime/model/tokenizer.json" ]'
check "o pacote traz o ONNX Runtime do Linux x64" 'ls "$ext"/index-runtime/node_modules/onnxruntime-node/bin/napi-v*/linux/x64/onnxruntime_binding.node >/dev/null 2>&1'

# repositório de teste
proj="$work/projeto"
mkdir -p "$proj/src"
git -C "$proj" init -q -b main
printf 'function calcularFrete(peso, distancia) {\n  // valor cobrado para entregar a encomenda\n  return peso * 2 + distancia * 0.5;\n}\nmodule.exports = { calcularFrete };\n' >"$proj/src/frete.js"
printf '# Loja\n\nCatálogo de produtos e carrinho de compras.\n' >"$proj/README.md"
git -C "$proj" add .
git -C "$proj" -c user.email=t@t -c user.name=t commit -qm inicial

# 2. a IDE abre o repositório e o índice começa sozinho
launch
check "o worker do perfil começa sozinho" 'wait_for 90 has_worker'
pid=$(worker_pid)
check "o worker é o processo do índice com o runtime da IDE" 'tr "\0" " " </proc/$pid/cmdline | grep -q "project-index/worker.js"'
check "pasta do perfil com marca e profile.json" 'ls "$cache"/profiles/*/profile.json >/dev/null 2>&1 && [ -f "$cache/.apotheosys-index" ]'
check "o banco do repositório é criado" 'wait_for 60 has_db'
check "a busca por texto acha o símbolo" 'wait_for 60 found_text'
check "a busca semântica funciona com o modelo empacotado" 'wait_for 120 found_semantic'
ask_index status '{}' >"$work/status.json"
check "o worker informa a semântica ligada" 'grep -q "\"semantic\":true" "$work/status.json"'

# 3. fechando a IDE, o worker sai sozinho
close_ide
check "sem janelas, o worker sai sozinho" 'wait_for 60 "! alive $pid"'
check "o worker.json some com o worker" '! ls "$cache"/profiles/*/worker.json >/dev/null 2>&1'

# 4. remoção com a IDE aberta
launch
check "reabrindo, o worker volta" 'wait_for 90 has_worker'
pid=$(worker_pid)
bash "$repo/install.sh" --remove >"$work/remove.log" 2>&1
check "install.sh --remove encerra o worker" 'wait_for 10 "! alive $pid"'
check "o cache do índice é apagado" '[ ! -e "$cache" ] && [ ! -e "$HOME/.cache/apotheosys" ]'
check "o programa é apagado" '[ ! -e "$app/apotheosys" ]'
check "o repositório continua intacto" '[ -f "$proj/src/frete.js" ] && git -C "$proj" log --oneline | grep -q inicial'
close_ide

echo "$pass verificações passaram, $fail falharam"
if [ "$fail" -gt 0 ]; then
  echo "--- log da IDE"; tail -n 30 "$work/ide.log"
  exit 1
fi

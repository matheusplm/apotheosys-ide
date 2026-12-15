#!/usr/bin/env bash
# Instala ou atualiza a Apotheosys IDE no Linux x64, sem sudo.
#   curl -fsSL https://raw.githubusercontent.com/matheusplm/apotheosys-ide/main/install.sh | bash
# Rodar de novo atualiza. Configurações e conversas ficam fora da pasta do programa e não são tocadas.
#
# Remover:  bash install.sh --remove
#   encerra o worker do índice interno, apaga o programa (com o modelo do índice), o cache do índice
#   e os atalhos. Preserva a pasta data/ do modo portátil (conversas e configurações) e repositórios.
#
# Variáveis (a própria IDE usa no "Atualizar agora"):
#   APOTHEOSYS_DIR      pasta do programa (padrão: ~/.local/share/apotheosys-ide)
#   APOTHEOSYS_TARBALL  usa um .tar.gz já baixado
#   APOTHEOSYS_FROM_IDE sai com código 3 se, depois de atualizar, faltar um comando com sudo
set -euo pipefail

main() {
  if [ "${1:-}" = "--remove" ]; then
    remove
    return
  fi
  local url="https://github.com/matheusplm/apotheosys-ide/releases/latest/download/ApotheosysIDE-linux-x64.tar.gz"
  local dest="${APOTHEOSYS_DIR:-$HOME/.local/share/apotheosys-ide}"
  local tarball="${APOTHEOSYS_TARBALL:-}"
  dest="${dest%/}"

  [ "$(uname -s)" = Linux ] || fail "este instalador é só para Linux"
  [ "$(uname -m)" = x86_64 ] || fail "por enquanto só há versão para x86_64 (este computador é $(uname -m))"
  command -v tar >/dev/null || fail "falta o comando tar"
  # nunca troca uma pasta que não seja uma instalação do Apotheosys
  if [ -d "$dest" ] && [ -n "$(ls -A "$dest")" ] && ! is_apotheosys "$dest"; then
    fail "a pasta $dest já existe e não é uma instalação do Apotheosys"
  fi

  local new="$dest.novo.$$" old="$dest.antigo.$$" download=""
  trap "rm -rf '$new'; rm -f '$dest.baixando.$$'" EXIT
  mkdir -p "$(dirname "$dest")" "$new"

  if [ -z "$tarball" ]; then
    command -v curl >/dev/null || fail "falta o comando curl"
    download="$dest.baixando.$$"
    echo "Baixando a versão mais nova (uns 320 MB)..."
    curl -fL --progress-bar -o "$download" "$url" || fail "não consegui baixar"
    tarball="$download"
  fi

  echo "Instalando em $dest..."
  tar -xzf "$tarball" -C "$new" --strip-components=1 || fail "o arquivo baixado veio com problema; rode de novo"
  is_apotheosys "$new" && [ -x "$new/bin/apotheosys" ] || fail "o pacote não parece ser o Apotheosys"

  local had_suid=""
  [ -u "$dest/chrome-sandbox" ] && had_suid=1
  if [ -e "$dest" ]; then mv "$dest" "$old"; fi
  if ! mv "$new" "$dest"; then
    [ -e "$old" ] && mv "$old" "$dest"
    fail "não consegui trocar a pasta"
  fi
  # modo portátil: os dados do usuário ficam dentro da pasta do programa
  if [ -d "$old/data" ]; then mv "$old/data" "$dest/data"; fi
  rm -rf "$old" 2>/dev/null || echo "Aviso: apague a versão antiga em $old quando puder."

  shortcuts "$dest"

  local version
  version="$(grep -m1 '"version"' "$dest/resources/app/extensions/apotheosys/package.json" 2>/dev/null | cut -d'"' -f4 || true)"
  echo
  echo "Pronto: Apotheosys ${version} instalado."
  echo "Abra pelo menu de aplicativos ou com o comando: apotheosys"
  case ":$PATH:" in
    *":$HOME/.local/bin:"*) ;;
    *) echo "Se o comando não for encontrado, abra um terminal novo (ou use $HOME/.local/bin/apotheosys)." ;;
  esac
  if grep -qi microsoft /proc/version 2>/dev/null; then
    echo "Você está no WSL: a janela abre pelo WSLg. Se preferir, a versão para Windows também funciona."
  fi

  # Ubuntu 23.10 ou mais novo bloqueia o isolamento do Chromium sem este ajuste
  local restricted
  restricted="$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || true)"
  if [ -n "$had_suid" ] || [ "$restricted" = 1 ]; then
    echo
    echo "Se a IDE não abrir (erro de \"sandbox\"), rode uma vez:"
    echo "  sudo chown root:root '$dest/chrome-sandbox' && sudo chmod 4755 '$dest/chrome-sandbox'"
    if [ -n "$had_suid" ] && [ -n "${APOTHEOSYS_FROM_IDE:-}" ]; then exit 3; fi
  fi
}

# mesmo caminho de lib/project-index/paths.js; só é apagado com o arquivo-marca do índice
index_dir() {
  echo "${XDG_CACHE_HOME:-$HOME/.cache}/apotheosys/project-index"
}

stop_index_worker() {
  local dir="$1" pid=""
  [ -f "$dir/worker.json" ] || return 0
  pid="$(sed -n 's/.*"pid":\([0-9][0-9]*\).*/\1/p' "$dir/worker.json" | head -n1)"
  [ -n "$pid" ] || return 0
  # só encerra se o processo for mesmo o worker do índice
  if [ -r "/proc/$pid/cmdline" ] && tr '\0' ' ' <"/proc/$pid/cmdline" | grep -q 'project-index/worker.js'; then
    kill "$pid" 2>/dev/null || true
    for _ in 1 2 3 4 5 6; do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.5
    done
    kill -9 "$pid" 2>/dev/null || true
  fi
}

remove() {
  local dest="${APOTHEOSYS_DIR:-$HOME/.local/share/apotheosys-ide}" index profile
  dest="${dest%/}"
  index="$(index_dir)"
  # um worker por perfil da IDE, em profiles/<id>/
  stop_index_worker "$index"
  for profile in "$index"/profiles/*/; do
    [ -d "$profile" ] && stop_index_worker "${profile%/}"
  done
  if [ -f "$index/.apotheosys-index" ]; then
    rm -rf "$index"
    echo "Cache do índice removido: $index"
    # a pasta apotheosys do cache sai só se ficou vazia
    rmdir "$(dirname "$index")" 2>/dev/null || true
  fi
  # pasta que só tem data/ sobrou de uma remoção anterior: não há programa para apagar
  if [ -d "$dest" ] && [ -n "$(ls -A "$dest" | grep -vx data || true)" ]; then
    is_apotheosys "$dest" || fail "a pasta $dest não é uma instalação do Apotheosys; nada foi apagado"
    # apaga o programa e preserva data/ (conversas e configurações do modo portátil)
    find "$dest" -mindepth 1 -maxdepth 1 ! -name data -exec rm -rf {} +
    if [ -d "$dest/data" ]; then
      echo "Programa removido. Suas conversas e configurações continuam em $dest/data (apague à mão se quiser)."
    else
      rmdir "$dest" 2>/dev/null || true
      echo "Programa removido de $dest."
    fi
  fi
  local bin="$HOME/.local/bin/apotheosys" apps="${XDG_DATA_HOME:-$HOME/.local/share}/applications/apotheosys.desktop"
  if [ -L "$bin" ] && [ "$(readlink "$bin")" = "$dest/bin/apotheosys" ]; then rm -f "$bin"; fi
  [ -f "$apps" ] && grep -q "$dest/apotheosys" "$apps" && rm -f "$apps"
  echo "Pronto."
}

fail() {
  echo "Erro: $1" >&2
  exit 1
}

is_apotheosys() {
  grep -qs '"applicationName": *"apotheosys"' "$1/resources/app/product.json"
}

shortcuts() {
  local dest="$1" bin="$HOME/.local/bin/apotheosys" apps="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
  mkdir -p "$HOME/.local/bin" "$apps"
  if [ ! -e "$bin" ] || [ -L "$bin" ]; then ln -sfn "$dest/bin/apotheosys" "$bin"; fi
  cat >"$apps/apotheosys.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=Apotheosys IDE
Comment=IDE com várias IAs
Exec="$dest/apotheosys" %F
Icon=$dest/resources/app/resources/linux/code.png
Terminal=false
Categories=Development;IDE;
StartupWMClass=Apotheosys
DESKTOP
}

# tudo dentro de main: um download cortado do script não executa pela metade
main "$@"

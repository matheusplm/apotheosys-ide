# Como lançar uma versão

Quem usa só recebe o aviso de versão nova quando a release é **publicada** no GitHub. Rascunhos e tags sem release não aparecem para ninguém. Por isso o fluxo é seguro: nada chega aos usuários antes de os instaladores estarem anexados.

```
 1. versão + CHANGELOG ─► 2. testes ─► 3. compilar instaladores ─► 4. commit + tag + push
                                                                          │
                       GitHub Actions (release.yml): confere, testa, ◄────┘
                       empacota o .vsix e cria o RASCUNHO da release
                                                                          │
 5. publish-release.mjs: sobe os instaladores para o rascunho e publica ◄─┘
                                                                          │
 6. quem usa recebe o aviso com o botão Baixar (na próxima checagem diária) ◄┘
```

## Uma vez só: token do GitHub

O passo 5 envia arquivos de ~230 MB e ~320 MB, então ele roda na sua máquina, com um token:

1. Em GitHub, abra **Settings → Developer settings → Fine-grained tokens → Generate new token**.
2. Em **Repository access**, escolha **Only select repositories** e marque este repositório.
3. Em **Permissions**, dê **Contents: Read and write**. Nada além disso.
4. Guarde o token e use na hora de publicar: `GITHUB_TOKEN=github_pat_... node ide/scripts/publish-release.mjs --publish`.

Sem `GITHUB_TOKEN`, o script tenta o Git Credential Manager: usa o login do GitHub já salvo ou abre o login no navegador.

## Passo a passo

### 1. Versão e CHANGELOG

- Em `package.json`, troque `"version"`. Use [SemVer](https://semver.org/lang/pt-BR/): correção sobe o último número, novidade o do meio.
- Em `CHANGELOG.md`, crie a seção `## X.Y.Z` no topo, escrita para quem usa: o que muda para a pessoa, não o que mudou no código.

O workflow **recusa** a release se a tag não bater com o `package.json` ou se o CHANGELOG não tiver a seção. As notas da release saem dessa seção, juntando também as versões intermediárias que nunca foram publicadas.

Para ver as notas antes de lançar:

```bash
node ide/scripts/release-notes.mjs X.Y.Z "" 2.5.1   # tudo depois da 2.5.1 (a última publicada)
```

### 2. Testes

```bash
node test/run.js                       # tem que passar tudo
node test/integration/run.js --prompt  # interface + um prompt real
node test/integration/run.js --prompt=claude # inclui o cartão de uso do Claude
```

### 3. Instaladores

```bash
node ide/scripts/refresh.mjs --installer          # pacote do Windows + ide/dist/ApotheosysIDE-Setup-x64.exe
node ide/scripts/installer-linux.mjs # no Linux, com o checkout do Code-OSS e suas dependências de Linux
```

No Linux, use `--skip-build` para reaproveitar um pacote já compilado com módulos nativos para o mesmo sistema e arquitetura. O empacotador valida os módulos do SQLite, do log e do terminal antes de gerar o tarball. Os arquivos de pré-lançamento levam a versão beta no nome.

Os dois embutem a extensão do checkout e registram o SHA-256 do instalador e dos arquivos da trava de modelos em um arquivo `.build.json` ao lado de cada pacote. O passo 5 valida esse registro antes do envio. Se você mudar o código depois do build, gere os pacotes novamente.

### 4. Commit, tag e push

```bash
git commit -am "Versao X.Y.Z"
git tag vX.Y.Z
git push origin main vX.Y.Z
```

Em **Actions → Release**, acompanhe a execução. Em uns 5 minutos ela:
- confere a versão e o CHANGELOG;
- roda os testes;
- confere se o VSIX contém a versão e os arquivos da trava de modelos do checkout da tag;
- cria o rascunho da release com as notas e o `apotheosys-X.Y.Z.vsix`.

### 5. Subir os instaladores e publicar

```bash
node ide/scripts/publish-release.mjs --dry-run    # mostra o que vai subir, sem enviar nada
node ide/scripts/publish-release.mjs --publish    # sobe e publica
```

Sem `--publish`, os arquivos ficam no rascunho para você conferir no GitHub e publicar pelo botão **Publish release**.

Antes de enviar o tarball Linux, o script extrai o pacote e testa a extensão embutida. O teste abre a Central, confirma que ela recebeu o estado e repete a checagem após reabri-la. No Windows, roda pela distribuição WSL padrão. No Linux, usa a sessão gráfica ou o `xvfb-run` se a máquina estiver sem tela. Para conferir o pacote localmente, execute `bash ide/scripts/smoke-linux.sh caminho-do-tarball` no Linux ou WSL.

### 6. Conferir

- Uma versão estável aparece como **Latest** com os três arquivos. Quem usa a versão anterior recebe o aviso de atualização.
- Uma beta aparece como **Pre-release** com os três arquivos disponíveis para instalação manual.

## Quando algo dá errado

| Problema | O que fazer |
|---|---|
| O workflow falhou em "Conferir versão e CHANGELOG" | Corrija `package.json` ou `CHANGELOG.md`, faça commit, e recrie a tag: `git tag -f vX.Y.Z && git push -f origin vX.Y.Z` (só antes de publicar). |
| O workflow falhou nos testes | Corrija, faça commit e recrie a tag como acima. |
| Precisa recriar o rascunho de uma tag que já existe | Em **Actions → Release → Run workflow**, informe a tag. |
| `publish-release.mjs` diz que o instalador é de outra versão | Rode de novo o passo 3. |
| "Sem token do GitHub" | Veja [Uma vez só: token do GitHub](#uma-vez-só-token-do-github). |
| Publicou com um problema sério | Lance uma versão de correção (X.Y.Z+1). Apagar a release faz quem já recebeu o aviso cair num link quebrado. |

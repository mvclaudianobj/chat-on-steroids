# Release

## Versão
- Produto `X.Y.Z.N` (Z = versão da comunidade; N = revisão Marks). `package.json`/lockfile `X.Y.Z+N`; `APP_VERSION`,
  `extension/manifest.json`, `electron-builder.yml` (`buildVersion`, `extraMetadata.version`) = `X.Y.Z.N` e
  `buildNumber: 'N'`; `.deb` = `X.Y.Z.N-N`. CHANGELOG `## [X.Y.Z.N]`, notas `docs/release-notes/vX.Y.Z.N.md`,
  What's new (`src/renderer/whats-new.ts` + `scripts/verify-whats-new.cjs`).
- Conferir antes da tag: `GITHUB_REF_TYPE=tag GITHUB_REF_NAME=vX.Y.Z.N node scripts/verify-release-version.mjs`.
- Merge novo da comunidade começa em N=1; correções sobre a mesma base incrementam N.

## Caminho principal: release local (`npm run release:local -- --tag vX.Y.Z.N`)
Rodado de um worktree limpo exatamente na tag. Etapas: preflight → typecheck + suíte (pelo guard) → pacotes Linux
x64/arm64 e Windows x64/arm64 (wine) → montagem (extensão, fontes nativas, SHA256SUMS) → **assinatura do Firefox por
último** → `gh release create` no repositório público com `--target` = commit sem código → verificação por download →
mover para `$RELEASES_BACKUP/vX.Y.Z.N` → limpar. Use `--dry-run` antes (para antes de assinar).
Chaves AMO só por variável de ambiente ou arquivo fora do repositório; nunca em log.

## Regras que não se negociam
- **A Mozilla assina cada versão do add-on uma única vez.** Se a assinatura acontecer e a release falhar depois, aquela
  versão está queimada: suba N. Por isso a assinatura é a última etapa antes de publicar.
- Nunca sobrescrever tag publicada nem apagar release sem o CEO.
- Tag da release pública aponta para o commit sem código; nada de código no público.
- Conferir no fim: `curl -s https://api.github.com/repos/<público>/releases/latest` devolve a tag nova e os 11 arquivos
  (2 `.exe`, 2 AppImage, 2 `.deb`, extensão `.zip`, fontes nativas `.tar.gz`, `.xpi`, `firefox-updates.json`,
  `SHA256SUMS.txt`); baixar de volta e `sha256sum -c`.
- Notas: diga com clareza o que é verificado só no Linux.

## Plano B: montagem manual a partir de um run do CI privado
Se o CI já gerou pacotes e add-on assinado mas um job de verificação falhou por motivo não-bloqueante (decisão do
CEO): baixar artefatos por artefato com retomada (o `gh run download` trava em arquivos grandes — use a API
`actions/artifacts/<id>/zip` com `curl -C -`), gerar a extensão a partir da tag, conferir versões do `.deb`,
`firefox-update-manifest.mjs --verify-signed`, SHA256SUMS, `verify:tunnel-current`, ausência da release, e publicar.

## Depois de publicar
Aviso ao CEO (chat "Aviso do gerente para o CEO. Responda somente com este texto, sem usar ferramentas: …", que sai no
WhatsApp), `latest.txt` do backup, commit das notas publicadas se diferirem do repositório, `HANDOFF.md`.

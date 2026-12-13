# Estado para passagem entre IAs

Última atualização: 2026-12-13.

## Estado atual

- Produção: `/home/ubuntu/fastlive`, branch `production`, versão `1.2.0`. Containers `fastlive-app-1` (`healthy`, `ReadOnly=true`, `CapDrop=[ALL]`), `fastlive-livekit-1`, `fastlive-caddy-1` e `fastlive-duckdns-1` (com volumes HTTPS `fastlive_caddy_data` e `fastlive_caddy_config` preservados), configurado localmente em `.env` com `MAX_VIEWERS=10` e `MAX_SCREENS=10`. Produção e teste estão alinhados e sincronizados com `origin`.
- Teste: `/home/ubuntu/fastlive-staging`, branch `staging`, versão `1.2.0`. Container `fastlive-app-staging` (projeto `fastlive-staging`, `healthy`, `ReadOnly=true`, `CapDrop=[ALL]`), configurado localmente em `.env.staging` com `MAX_VIEWERS=10` e `MAX_SCREENS=10`.
- Produção é acessada na raiz do domínio principal configurado no `.env` (`https://${DOMAIN}`); teste na raiz do subdomínio de teste (`https://${STAGING_DOMAIN}`).
- Toda a identidade do projeto e da infraestrutura da VPS foi migrada para **FastLive**.

## Comportamento implementado

- Identidade visual e operacional **FastLive** nos ambientes de teste e produção (ícone SVG vetorial, cabeçalho estilizado, pastas `/home/ubuntu/fastlive` e `/home/ubuntu/fastlive-staging` e containers `fastlive-*`).
- Abrir a página consulta `GET /api/status` (sem gerar JWT nem consultar TURN) e atualiza o lobby automaticamente a cada 5 s enquanto visível, mostrando quem está transmitindo, contagem de espectadores e status de sala cheia sem expulsar para tela de erro. A sala só é criada quando alguém clica em **Transmitir** (`POST /api/start`), com janela inicial de 15 s (`HOST_START_GRACE_MS`), nome opcional do anfitrião e sem senha de transmissão. `/api/heartbeat` responde HTTP `403`.
- Áudio desmarcado inicialmente; 1080p selecionado por padrão (com persistência local de nome, volume e qualidade preferida, mantendo o checkbox de áudio sempre desmarcado ao abrir).
- A captura solicita `windowAudio: 'window'` temporariamente quando se cria a captura de tela (`app/public/js/capture.js`). Com navegador compatível, escolher uma janela permite ao navegador oferecer áudio do aplicativo. Compartilhar o monitor inteiro ainda pode incluir todo o áudio do Windows.
- Frontend modularizado em ES Modules nativos (`app/public/js/{utils,api,capture,stats,main}.js`) sem build step, com atualização de áudio (`syncAudioElements`) desacoplada do `render()` de DOM, `room.startAudio()` liberado também no anfitrião, `Promise.allSettled` no botão de ativar som, Screen Wake Lock enquanto assistindo/transmitindo e barra `.controls` responsiva no celular/iOS.
- Overlay discreta no canto superior direito (`#stream-quality`) mostrando resolução e FPS reais da stream em foco (ex.: `1080p · 30 fps`), clicável (ou tecla `I`) para expandir estatísticas extras sob demanda (resolução exata, quadros, bitrate, codec, `Encoder`/`Decoder`, `Limite` de envio, perda, jitter e latência), com proteção contra médias defasadas (`dt > 5 s`).
- Barra de controles do rodapé (`.controls`), overlay de qualidade e cursor em tela cheia ocultam automaticamente após 3 segundos de inatividade do mouse sobre o vídeo, somem ao sair da área do vídeo e reaparecem ao movimentar o mouse.
- Atalhos de teclado no player (`F` tela cheia, `M` mudo, `↑`/`↓` volume, `G` grade, `1`–`9` telas, `I` estatísticas, `P` pessoas na sala, `?` painel de atalhos, `Esc` fecha painéis).
- Diálogo reutilizável para convidados escolherem qualidade (`1080p` padrão / `720p`) e áudio (desmarcado por padrão) antes de transmitir, além de botão **Trocar tela** (anfitrião e convidado transmitindo) sem encerrar a sala e com recuperação limpa em erro pós-despublicação.
- Avisos discretos (`toast`) quando alguém entra, sai ou inicia/troca transmissão, e `sendBeacon('/api/unshare')` no `pagehide` para convidados transmitindo.
- Controles individuais de áudio por quadro no modo grade (mudo, volume relativo e botão "ouvir só esta tela").
- Lista de pessoas na sala (`👥` / tecla `P`) para convidados (e para o anfitrião em tela cheia), exibindo contagem `X de Y assistindo` e status `· transmitindo`.
- Continuidade da sala após o anfitrião parar a própria tela enquanto houver ao menos um convidado transmitindo (`stayWatching`): o anfitrião continua assistindo na mesma sessão (podendo voltar a transmitir), e a sala encerra automaticamente quando o último transmissor parar ou sair.
- Codec preferencial de transmissão configurado para **H.264** (com fallback automático para **VP8** via `backupCodec`), com `simulcast: false` e framerate travado em **30 fps** em todas as qualidades para reduzir uso de CPU e upload.
- Backend endurecido (`app/server.js`): fila única (`sessionQueue`) para todas as mutações de sala, timeout de 5 s no TURN da Cloudflare fora da fila, reservas curtas (`pendingViewers`) contra explosão simultânea de entradas, reconciliação de sala no startup isolada por `metadata.owner` (`fastlive:<PORT>`), graceful shutdown (`SIGTERM`/`SIGINT`), `timingSafeEqual` em `hostSecret`, rate limiting por IP resistente a spoofing de `X-Forwarded-For`, `ETag` + `304 Not Modified`, CSP estrita, `Permissions-Policy`, `HEALTHCHECK` no `Dockerfile`, endurecimento do container (`read_only`, `cap_drop: ALL`, rotação de logs), CI em `.github/workflows/ci.yml` e 16 testes automatizados (`npm test`).

## Tags de retorno existentes

- `production-stable-2026-10-30`: snapshot inicial da produção antes da separação dos ambientes.
- `production-before-unified-entry-2026-10-30`: produção antes do link único e remoção da senha.
- `production-before-window-audio-2026-11-02`: produção antes da alteração de captura de áudio por janela.
- `production-before-fastlive-rebrand-2026-11-03`: produção antes do rebrand visual para FastLive.
- `production-before-vps-rename-2026-11-03`: produção antes da migração das pastas e containers da VPS para `fastlive`.
- `production-before-root-link-2026-11-03`: produção antes de o link compartilhado passar a ser a raiz do domínio.
- `production-before-player-enhancements-2026-11-26`: produção antes da promoção dos recursos do player, lista de participantes, troca de tela e continuidade de sala.
- `production-before-h264-30fps-2026-11-26`: produção antes da promoção do codec `H.264`, trava em `30 fps`, `simulcast: false` e indicadores de aceleração/limite.
- `production-before-on-demand-room-2026-11-29`: produção antes da criação de sala sob demanda (sem reserva/heartbeat ao apenas abrir a página).
- `production-before-v1.2.0-2026-12-13`: produção antes da promoção da versão `1.2.0` (estabilidade, hardening, ETag/CSP, lobby reativo, ES Modules e testes).
- `v1.0.0`, `v1.1.0` e `v1.2.0`: tags de versão.

## Última promoção

- Promovida para produção em 2026-12-13 a versão **1.2.0** validada pelo usuário em teste (commits `a848bcc` e `6a30f49` em `staging`; commits `408b7b5` e `9e2452a` em `production`; tag de retorno `production-before-v1.2.0-2026-12-13`; tag de versão `v1.2.0`). Não havia salas LiveKit ativas no momento do deploy. Somente `fastlive-app-1` foi reconstruído (`healthy`, 16/16 testes passando); LiveKit, Caddy e DuckDNS permaneceram em execução sem interrupção.

## Próximo passo

Produção e teste estão alinhados na versão `1.2.0` e sincronizados com `origin` (`git@github.com:daviferreirax/FastLive.git`). Aguardar o próximo pedido do usuário; não publicar alterações nem alterar produção sem pedido explícito.

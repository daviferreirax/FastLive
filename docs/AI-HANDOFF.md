# Estado para passagem entre IAs

Última atualização: 2026-12-12.

## Estado atual

- Produção: `/home/ubuntu/fastlive`, branch `production`. Containers `fastlive-app-1`, `fastlive-livekit-1`, `fastlive-caddy-1` e `fastlive-duckdns-1` (com volumes HTTPS `fastlive_caddy_data` e `fastlive_caddy_config` preservados), configurado localmente em `.env` com `MAX_VIEWERS=10` e `MAX_SCREENS=10`. Produção segue no commit `1674d16` sem alterações.
- Teste: `/home/ubuntu/fastlive-staging`, branch `staging`. Container `fastlive-app-staging` (projeto `fastlive-staging`, `healthy`), configurado localmente em `.env.staging` com `MAX_VIEWERS=10` e `MAX_SCREENS=10`. Contém o pacote de correções de estabilidade, melhorias de UX/infraestrutura e testes automatizados aguardando validação manual do usuário.
- Produção é acessada na raiz do domínio principal configurado no `.env` (`https://${DOMAIN}`); teste na raiz do subdomínio de teste (`https://${STAGING_DOMAIN}`).
- Toda a identidade do projeto e da infraestrutura da VPS foi migrada para **FastLive**.

## Comportamento implementado

- Identidade visual e operacional **FastLive** nos ambientes de teste e produção (ícone SVG vetorial, cabeçalho estilizado, pastas `/home/ubuntu/fastlive` e `/home/ubuntu/fastlive-staging` e containers `fastlive-*`).
- Abrir a página não cria nem reserva sala antecipadamente (`/api/enter` retorna `role: 'idle'` quando não há transmissão no ar). A sala só é criada quando alguém clica em **Transmitir** e escolhe a tela (`POST /api/start`), com janela curta de 15 s de inicialização (`HOST_START_GRACE_MS`) e sem heartbeat infinito; assim, abas deixadas abertas não travam o site para os próximos visitantes. `/api/heartbeat` responde HTTP `403` para encerrar timers de abas antigas, e entrar como convidado revalida o estado atual no submit antes de conectar. A senha de transmissão foi removida.
- Áudio desmarcado inicialmente; 1080p selecionado por padrão.
- A captura solicita `windowAudio: 'window'` temporariamente quando se cria a captura de tela. Com navegador compatível, escolher uma janela permite ao navegador oferecer áudio do aplicativo. Compartilhar o monitor inteiro ainda pode incluir todo o áudio do Windows.
- Overlay discreta no canto superior direito (`#stream-quality`) mostrando resolução e FPS reais da stream em foco (ex.: `1080p · 30 fps`), clicável (ou tecla `I`) para expandir estatísticas extras sob demanda (resolução exata, quadros, bitrate, codec, `Encoder`/`Decoder`, `Limite` de envio, perda, jitter e latência).
- Barra de controles do rodapé (`.controls`), overlay de qualidade e cursor em tela cheia ocultam automaticamente após 3 segundos de inatividade do mouse sobre o vídeo, somem ao sair da área do vídeo e reaparecem ao movimentar o mouse.
- Atalhos de teclado no player (`F` tela cheia, `M` mudo, `↑`/`↓` volume, `G` grade, `1`–`9` telas, `I` estatísticas, `P` pessoas na sala, `Esc` fecha painéis).
- Seletor manual de qualidade (`Auto` / `1080p` / `720p` / `360p`) para quem assiste (oculto automaticamente quando a stream tem camada única).
- Diálogo reutilizável para convidados escolherem qualidade (`1080p` padrão / `720p`) e áudio (desmarcado por padrão) antes de transmitir, além de botão **Trocar tela** (anfitrião e convidado transmitindo) sem encerrar a sala.
- Avisos discretos (`toast`) quando alguém entra, sai ou inicia/troca transmissão.
- Controles individuais de áudio por quadro no modo grade (mudo, volume relativo e botão "ouvir só esta tela").
- Lista de pessoas na sala (`👥` / tecla `P`) para convidados (e para o anfitrião em tela cheia), exibindo contagem `X de Y assistindo` e status `· transmitindo`.
- Continuidade da sala após saída do anfitrião enquanto houver ao menos um convidado transmitindo, encerrando automaticamente quando o último transmissor parar ou sair.
- Codec preferencial de transmissão configurado para **H.264** (com fallback automático para **VP8** via `backupCodec`), com `simulcast: false` e framerate travado em **30 fps** em todas as qualidades para reduzir uso de CPU e upload.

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
- `v1.0.0` e `v1.1.0`: tags do projeto upstream.

## Última promoção

- Promovida para produção em 2026-11-29 a criação da sala sob demanda validada em teste (sem reserva nem heartbeat infinito ao apenas abrir a página): `/api/enter` devolve `role: 'idle'` sem criar sala, `POST /api/start` cria a sala ao iniciar transmissão com janela inicial de 15 s (`HOST_START_GRACE_MS`), `/api/heartbeat` retorna `403` para encerrar abas antigas e o envio do formulário de convidado revalida o estado da sala (commit `16ba960` em `staging`; commit `107f516` em `production`; tag de retorno `production-before-on-demand-room-2026-11-29`). Não havia salas LiveKit ativas no momento do deploy.

- **Em teste (`staging`) — pacote de correções, hardening, modularização e testes (2026-12-12):**
  - Backend (`app/server.js`): fila única (`sessionQueue`) para todas as mutações (`enter`, `start`, `stop`, `share`, `unshare`, `status`, `sweepAbandonedRoom`), eliminando corrida `share`/`stop`; `iceServers()` com timeout de 5 s, deduplicação e execução fora da fila; reservas curtas (`pendingViewers`, 10 s) contra explosão simultânea de entradas acima de `MAX_VIEWERS`; `GET /api/status` leve sem JWT/TURN; reconciliação de sala ativa no startup isolada por metadata `owner` (`fastlive:<PORT>`); `SIGTERM`/`SIGINT` graceful shutdown; `crypto.timingSafeEqual` na validação de `hostSecret`; rate limiting por IP confiando em `X-Forwarded-For` apenas de loopback (último endereço da cadeia); `ETag` + `304 Not Modified` e suporte a `HEAD`; CSP estrita, `Permissions-Policy`, `X-Content-Type-Options`, `Referrer-Policy` e `X-Frame-Options`; timeouts HTTP explícitos no servidor Node; limpeza bidirecional de sockets no proxy WebSocket `/rtc`; `stayWatching` em `/api/stop`; nome personalizado do anfitrião; remoção da rota morta `/api/watch`.
  - Frontend (`app/public/`): modularizado em ES Modules nativos (`public/js/{utils,api,capture,stats,main}.js`) sem build step; atualização de volume/mudo (`syncAudioElements`) desacoplada do `render()` de DOM + cache de listas/abas; `room.startAudio()` também chamado no `startStream()` do anfitrião; `Promise.allSettled` no `#unmute`; `applyWatchQualityToPub` não força override em `Auto` no `TrackSubscribed`; proteção contra `dt > 5 s` e reset de `lastStats` no cálculo de bitrate/perda; limpeza completa de `audio`/`video`, timers de 3 s e listeners de reconexão do host; lobby reativo via `/api/status` (5 s enquanto visível); recuperação em falha pós-`unpublishScreen` no `Trocar tela`; `joinBusy`, `stopBusy`, `sendBeacon('/api/unshare')` no `pagehide`, persistência de volume/qualidade (áudio sempre desmarcado por padrão), Screen Wake Lock, painel de atalhos (`?`) e responsividade mobile/iOS.
  - Infra/qualidade: versão `1.2.0` em `app/package.json` + `CHANGELOG.md`; `HEALTHCHECK` no `app/Dockerfile`; `read_only: true`, `cap_drop: [ALL]`, `no-new-privileges:true`, `pids_limit: 128` e rotação de logs (`10m` × 3) nos Compose; validação de IP no entrypoint do LiveKit; `umask 077` e validação de entrada em `setup.sh`; remoção de `STATIC_WATCH_SLUG` residual; headers CSP/Permissions-Policy no `Caddyfile`; `max_participants: 11` no `livekit.yaml`; CI em `.github/workflows/ci.yml`; suíte de 16 testes automatizados (`app/server.test.js` + `app/frontend.test.mjs`).

## Próximo passo

Aguardar testes manuais do usuário no ambiente de teste (`https://${STAGING_DOMAIN}`). Só promover para produção (`/home/ubuntu/fastlive`, branch `production`) e/ou publicar em `origin` quando o usuário pedir explicitamente.

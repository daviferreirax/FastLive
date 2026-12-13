# Changelog

Todas as mudanças relevantes do FastLive ficam registradas aqui.
O formato segue o [Keep a Changelog](https://keepachangelog.com/pt-BR/1.1.0/) e o projeto usa [versionamento semântico](https://semver.org/lang/pt-BR/).

## [Não lançado]

## [1.2.0] - 2026-12-13

### Recursos e melhorias
- Entrada unificada pela raiz do domínio sem senha, com criação de sala sob demanda (`POST /api/start`), consulta leve de lobby (`GET /api/status`) e nome opcional para o anfitrião.
- Captura de áudio por janela do aplicativo (`windowAudio`) com áudio desmarcado por padrão e qualidade padrão em 1080p a 30 fps (H.264 com fallback VP8, camada única para favorecer aceleração por hardware).
- Player aprimorado com estatísticas WebRTC sob demanda (`I`), lista de pessoas (`P`), atalhos de teclado com painel de ajuda (`?`), auto-ocultação de controles/cursor, troca de tela sem encerrar a sala, controles individuais de áudio na grade e Screen Wake Lock.
- Continuidade da sala quando o anfitrião para a própria tela havendo outro convidado transmitindo (mantendo o anfitrião assistindo na mesma conexão).
- Persistência local de nome, volume e qualidade preferida (`localStorage`).

### Correções, segurança e infraestrutura
- Fila unificada de mutações de sala no backend, timeout de 5 s no Cloudflare TURN fora da fila, reservas curtas contra explosão simultânea de entradas, reconciliação de sala ativa isolada por ambiente e encerramento gracioso (`SIGTERM`/`SIGINT`).
- Rate limiting por IP resistente a spoofing de `X-Forwarded-For`, comparação em tempo constante de `hostSecret`, `ETag`/`304 Not Modified` para arquivos estáticos, CSP estrita e `Permissions-Policy`.
- Modularização do frontend em ES Modules nativos (`public/js/`), separação de atualização de áudio do `render()` de DOM, liberação de `startAudio()` no anfitrião, `Promise.allSettled` no botão de ativar som e limpeza de timers/listeners/streams.
- `HEALTHCHECK` no Dockerfile, rotação de logs e endurecimento do container `app` (`read_only`, `cap_drop: ALL`), validação de IP no entrypoint do LiveKit, `umask 077` e validação em `setup.sh`.
- Suíte de testes automatizados (`npm test` com `node --test`) e workflow de CI no GitHub Actions.

## [1.1.0] - 2026-10-27

### Recursos
- Quem assiste também pode transmitir a própria tela, sem senha, pelo botão **Transmitir minha tela**. Várias telas ficam no ar ao mesmo tempo (padrão 3, `MAX_SCREENS`); cada pessoa escolhe uma em destaque ou vê todas em grade. Telas fora de vista não gastam internet.
- Quem criou a sala também vê as telas dos outros.

### Correções
- O microfone só é usado como entrada de áudio no Firefox. Nos outros navegadores, uma tela sem som agora só mostra um aviso, em vez de transmitir o microfone.

### Melhorias
- README: seção de requisitos no topo e resposta clara sobre instalar no Windows.
- Instalação com IA: prompt curto e roteiro detalhado em `docs/INSTALAR-COM-IA.md` (detecção de CGNAT, verificação de portas, segredos protegidos, teste final e modo de atualização).

## [1.0.0] - 2026-10-27

Primeira versão pública.

### Recursos
- Transmissão de tela com áudio pelo navegador, protegida por senha; quem assiste só precisa do link, sem conta.
- Qualidade 720p ou 1080p a 60 fps, com camadas menores automáticas para quem tem internet fraca.
- Uma transmissão por vez, com limite de espectadores configurável (`MAX_VIEWERS`).
- Áudio do sistema no Chrome/Edge para Windows, áudio de abas no macOS/Linux e entrada de áudio ("Monitor of …") como alternativa no Firefox.
- Avisos de transmissão sem áudio e botão para ativar o som quando o navegador bloqueia.
- Tudo em Docker: LiveKit (vídeo), Caddy (HTTPS automático) e o site em Node.js; roda em `amd64` e `arm64` (Raspberry Pi).
- Funciona sem abrir portas (CGNAT, Starlink, 4G) com Cloudflare Tunnel e TURN do Cloudflare, ambos opcionais.
- DuckDNS opcional para domínio grátis.
- Instalação guiada por IA (Claude Code ou Codex) com um prompt pronto, além do passo a passo manual.
- `/healthz` informa a versão em execução.

[Não lançado]: https://github.com/daviferreirax/FastLive/compare/v1.2.0...HEAD
[1.2.0]: https://github.com/daviferreirax/FastLive/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/daviferreirax/FastLive/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/daviferreirax/FastLive/releases/tag/v1.0.0

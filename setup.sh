#!/bin/sh
# Cria o arquivo .env do FastLive com perguntas simples.
set -e
cd "$(dirname "$0")"

if [ -f .env ]; then
  printf 'Já existe um .env. Sobrescrever? [s/N] '
  read -r answer
  [ "$answer" = "s" ] || [ "$answer" = "S" ] || exit 0
fi

printf 'Seu subdomínio no DuckDNS (só o nome, ex.: meu-fastlive) ou o domínio completo se usar outro DDNS: '
read -r name
name=$(printf '%s' "$name" | tr -d ' \t\r\n')
if [ -z "$name" ]; then
  echo 'Erro: informe um subdomínio DuckDNS ou domínio completo.' >&2
  exit 1
fi
case "$name" in
  *.*) domain="$name"; duck_sub="" ;;
  *)   domain="$name.duckdns.org"; duck_sub="$name" ;;
esac

duck_token=""
if [ -n "$duck_sub" ]; then
  printf 'Token do DuckDNS (aparece no topo de duckdns.org depois de entrar): '
  read -r duck_token
  duck_token=$(printf '%s' "$duck_token" | tr -d ' \t\r\n')
  if [ -z "$duck_token" ]; then
    echo 'Erro: informe o token do DuckDNS.' >&2
    exit 1
  fi
fi

secret=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')

(
  umask 077
  {
    echo "DOMAIN=$domain"
    echo "LIVEKIT_API_KEY=fastlive"
    echo "LIVEKIT_API_SECRET=$secret"
    echo "MAX_VIEWERS=5"
    echo "MAX_SCREENS=3"
    echo "APP_PORT=3077"
    if [ -n "$duck_sub" ]; then
      echo "COMPOSE_PROFILES=duckdns"
      echo "DUCKDNS_SUBDOMAIN=$duck_sub"
      echo "DUCKDNS_TOKEN=$duck_token"
    fi
  } > .env
)

echo "Pronto! .env criado com permissão 600 para https://$domain"
echo "Agora rode: docker compose up -d --build"

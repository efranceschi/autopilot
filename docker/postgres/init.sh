#!/bin/sh
# Cria os dois papéis do Auto Pilot no primeiro start do Postgres (o mesmo que scripts/db-setup.sql),
# com as senhas de AUTOPILOT_DB_OWNER_PASSWORD e AUTOPILOT_DB_APP_PASSWORD.
set -eu
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres \
  -v owner_pw="$AUTOPILOT_DB_OWNER_PASSWORD" -v app_pw="$AUTOPILOT_DB_APP_PASSWORD" <<'SQL'
CREATE ROLE autopilot_owner LOGIN PASSWORD :'owner_pw';
CREATE ROLE autopilot_app LOGIN PASSWORD :'app_pw';
CREATE DATABASE autopilot OWNER autopilot_owner;
SQL

#!/bin/sh
# Creates a self-signed TLS certificate (once) so apps connecting over the
# internet get encrypted connections to Postgres and MongoDB.
set -eu

if [ ! -f /certs/ca.crt ]; then
  echo "Generating self-signed certificate for ${PUBLIC_HOST:-localhost}"
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
    -subj "/CN=${PUBLIC_HOST:-localhost}" \
    -keyout /certs/ca.key -out /certs/ca.crt 2>/dev/null
fi

# Postgres (alpine image) runs as uid 70, MongoDB and Redis as uid 999; each needs its own key copy.
mkdir -p /certs/pg /certs/mongo
cp /certs/ca.crt /certs/pg/server.crt
cp /certs/ca.key /certs/pg/server.key
chown -R 70:70 /certs/pg && chmod 600 /certs/pg/server.key

cat /certs/ca.key /certs/ca.crt > /certs/mongo/mongo.pem
cp /certs/ca.crt /certs/mongo/ca.crt
chown -R 999:999 /certs/mongo && chmod 600 /certs/mongo/mongo.pem
# Redis (alpine image) also runs as uid 999.
mkdir -p /certs/redis
cp /certs/ca.crt /certs/redis/server.crt
cp /certs/ca.key /certs/redis/server.key
cp /certs/ca.crt /certs/redis/ca.crt
chown -R 999:1000 /certs/redis && chmod 600 /certs/redis/server.key
echo "Certificates ready"

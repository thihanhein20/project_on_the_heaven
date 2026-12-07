# Overview

Heaven is a self-hosted personal cloud. It runs PostgreSQL, MongoDB and Redis databases, file storage buckets and monitoring on one server that its owner controls. Your apps connect to it the same way they would connect to a hosted database or object storage service.

## What Heaven gives an app

| Service | What you get | How your app uses it |
|---|---|---|
| **PostgreSQL** | A database with its own user and password | Any Postgres driver, with a connection string |
| **MongoDB** | A database with its own user and password | Any MongoDB driver, with a connection string |
| **Redis** | A private key space (`name:*`) with its own user | Any Redis client, with a connection string |
| **File storage** | A bucket with its own API key | An HTTP API: upload, download, list, delete, temporary links |
| **App Data** | Storage for iPhone apps and websites, a private space per install | An HTTP API with a key each install gets by registering. No secrets in the app. Records encrypted on the device can be [viewed with the phone's approval](encrypted-data.md) |
| **Monitoring** | Every database is checked every 30 seconds | Response time, uptime and outages in the dashboard, or from your own tools with the [Monitoring API](monitoring-api.md) |

Each database and bucket belongs to one project. A database user can only reach its own database, and a bucket key only works for its own bucket.

## Addresses on this server

| What | Address |
|---|---|
| Dashboard and HTTP API | `{{BASE_URL}}` |
| File storage API | `{{BASE_URL}}/storage/<bucket>/...` |
| App Data API | `{{BASE_URL}}/data/v1/<app-id>/...` |
| PostgreSQL | `{{DB_HOST}}:{{PG_PORT}}` (TLS) |
| MongoDB | `{{DB_HOST}}:{{MONGO_PORT}}` (TLS) |
| Redis | `{{DB_HOST}}:{{REDIS_PORT}}` (TLS) |
| These docs for AI agents | `{{BASE_URL}}/llms.txt` |

## Key ideas

- **Connection string.** Each database's page in the dashboard shows a ready-to-use connection string with the user and password filled in. Put it in your app's environment, for example `DATABASE_URL`, and never commit it.
- **Bucket API key.** Each bucket has one key that starts with `hvn_`. Your app's server sends it as `Authorization: Bearer <key>`. It never goes into browser or mobile app code.
<!-- if verified -->
- **Verified TLS certificate.** The database ports use TLS with the same free, automatically renewed certificate as the dashboard, for `{{DB_HOST}}`. Drivers check it like any website's; the driver pages show the few that need a setting.
<!-- end -->
<!-- if not verified -->
- **Self-signed TLS certificate.** The database ports use TLS with a certificate made by the server itself. Connections are encrypted, but drivers must be told not to verify the certificate against a public authority. The driver pages in these docs show the exact option for each driver.
<!-- end -->
- **Store paths, not files.** Upload files to a bucket and keep the returned `path` in your database row.

## Where to go next

- [Quickstart](quickstart.md): connect an app to a database and a bucket in five minutes.
- [For AI agents](for-ai-agents.md): the rules a coding agent should follow when building on Heaven.
- [PostgreSQL](postgresql.md), [MongoDB](mongodb.md) and [Redis](redis.md): driver examples.
- [Storage API](storage-api.md): every file storage endpoint.
- [Monitoring API](monitoring-api.md): read health, response times and server resources with a read-only account.
- [App Data](app-data.md): store the data of iPhone apps and websites, with Swift and JavaScript examples.
- [Encrypted app data](encrypted-data.md): keep records locked on the server, and view them in the dashboard after approving on your phone.

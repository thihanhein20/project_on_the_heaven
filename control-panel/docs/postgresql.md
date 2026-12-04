# PostgreSQL

Connect to a Heaven PostgreSQL database from Node.js, Python, Go or the command line. The connection string looks like this:

```text
postgresql://blog_user:PASSWORD@{{DB_HOST}}:{{PG_PORT}}/blog?sslmode=require
```

> [!IMPORTANT]
> **node-postgres (`pg`) and the libraries built on it** (Drizzle, Knex, Prisma's `@prisma/adapter-pg`) treat `sslmode=require` as "verify the certificate", which fails with `self-signed certificate`. Use `sslmode=no-verify` with them. psql, psycopg, SQLAlchemy and Go pgx accept `sslmode=require` as it is.

## Connect

```js tab="Node.js"
// npm install pg
import pg from "pg";

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL.replace("sslmode=require", "sslmode=no-verify"),
  max: 10,
});

const { rows } = await pool.query("select id, title from posts where author_id = $1", [42]);
```

```python tab="Python"
# pip install "psycopg[binary]"
import os
import psycopg

with psycopg.connect(os.environ["DATABASE_URL"]) as conn:
    rows = conn.execute("select id, title from posts where author_id = %s", (42,)).fetchall()
```

```go tab="Go"
// go get github.com/jackc/pgx/v5
pool, err := pgxpool.New(ctx, os.Getenv("DATABASE_URL"))
if err != nil {
	log.Fatal(err)
}
defer pool.Close()

rows, err := pool.Query(ctx, "select id, title from posts where author_id = $1", 42)
```

```bash tab="psql"
psql "$DATABASE_URL"
```

## ORMs

```js tab="Drizzle"
// npm install drizzle-orm pg
import { drizzle } from "drizzle-orm/node-postgres";

export const db = drizzle(process.env.DATABASE_URL.replace("sslmode=require", "sslmode=no-verify"));
```

```python tab="SQLAlchemy"
# pip install sqlalchemy "psycopg[binary]"
import os
from sqlalchemy import create_engine

url = os.environ["DATABASE_URL"].replace("postgresql://", "postgresql+psycopg://", 1)
engine = create_engine(url, pool_pre_ping=True)
```

## Creating tables

The database user owns its database, so run your migrations with the same connection string:

```sql
create table posts (
  id          bigint generated always as identity primary key,
  author_id   bigint not null,
  title       text not null,
  cover_path  text,               -- a path in a Heaven bucket, e.g. "covers/42.jpg"
  created_at  timestamptz not null default now()
);
create index on posts (author_id);
```

Trusted extensions such as `pgcrypto`, `citext`, `hstore` and `uuid-ossp` can be added with `create extension`. `gen_random_uuid()` is built in. Extensions that need a superuser or that are not installed on the server (for example `pgvector`) are not available.

## What the user cannot do

- Connect to any other database on the server, or create databases or users.
- Change server settings or use superuser-only features.

## Explorer and query console

The database's page in the dashboard has **Tables** (columns, keys and a data preview), **Diagram** (an ER diagram of foreign keys) and **Query** (a SQL console). The console connects as the database's own user. Each run is its own session, statements stop after 30 seconds, and at most 1,000 rows are returned.

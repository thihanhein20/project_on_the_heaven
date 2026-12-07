# Deploying Heaven on DigitalOcean

Takes about 15 minutes.

## 1. Create a droplet

- **Image:** Ubuntu 24.04 LTS
- **Size:** **2 GB RAM** (Basic, about $12/month) is comfortable. The **1 GB** droplet (about $6/month)
  works for a few small apps if you add swap (step 2b). Use 4 GB if you'll have many databases or
  a lot of data. Idle, the whole stack uses about 450 MB; MongoDB's cache is capped at 0.25 GB
  (`MONGO_CACHE_GB` in `.env`).
- **Authentication:** SSH key
- Optional but recommended: turn on **Backups** (droplet snapshots). Uploaded files use the
  droplet's disk, so add a **Volume** if you'll store a lot of files or data.

## 2. Install Docker

```bash
ssh root@YOUR_DROPLET_IP
curl -fsSL https://get.docker.com | sh
```

## 2b. Add swap (needed on 1 GB, recommended on 2 GB)

Swap is disk space used as overflow memory. Without it, a memory spike makes Linux kill a
database instead of slowing down for a moment.

```bash
fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
echo '/swapfile none swap sw 0 0' >> /etc/fstab        # keep it after reboots
echo 'vm.swappiness=10' > /etc/sysctl.d/99-heaven.conf && sysctl -p /etc/sysctl.d/99-heaven.conf
free -h                                                # "Swap:" should show 2.0Gi
```

The dashboard's **Server** page shows memory and swap use.

## 3. Get the code and configure it

```bash
git clone https://github.com/<you>/project_on_the_heaven.git heaven
cd heaven
./scripts/init-env.sh            # detects the droplet's public IP; prints your admin password
nano .env                        # review the settings below
```

**Save a copy of `.env` in your password manager now.** Restoring backups on a new server needs
its `SECRET_KEY` (database passwords are stored encrypted with it) and `BACKUP_PASSPHRASE`.

Settings to check in `.env`:

| Setting | Set it to |
|---|---|
| `ADMIN_EMAIL` | Your email: the first super admin account (or run `ADMIN_EMAIL=you@example.com ./scripts/init-env.sh`) |
| `PUBLIC_HOST` | Droplet IP, or a DNS name like `db.example.com` pointing to it |
| `DASHBOARD_DOMAIN` | e.g. `heaven.example.com` (A record → droplet IP). Gets HTTPS automatically, and the databases use the same certificate so apps can verify them (DNS only, not proxied). |
| `POSTGRES_BIND` / `MONGO_BIND` / `REDIS_BIND` | `127.0.0.1` if all your apps run on this droplet. `0.0.0.0` if apps elsewhere must connect. |

## 4. Firewall (important)

**Docker-published ports bypass `ufw`**, so use a **DigitalOcean Cloud Firewall**
(Networking → Firewalls), applied to the droplet:

| Inbound | Port | Sources |
|---|---|---|
| SSH | 22 | Your IP only, if possible |
| HTTP / HTTPS | 80, 443 | All (for the dashboard + Let's Encrypt) |
| PostgreSQL | 5432 | **Only your app servers' IPs**, and only if `POSTGRES_BIND=0.0.0.0` |
| MongoDB | 27017 | **Only your app servers' IPs**, and only if `MONGO_BIND=0.0.0.0` |
| Redis (TLS) | 6380 | **Only your app servers' IPs**, and only if `REDIS_BIND=0.0.0.0` |

If your apps run on serverless platforms without fixed IPs (Vercel, Netlify), you'd have to
open 5432/27017 to everyone. That works, since passwords are long and random and connections
use TLS, but it's safer to run those apps on the droplet itself or on a host with a static IP.

## 5. Start it

```bash
docker compose up -d --build
docker compose ps                # everything should be "running" / "healthy"
docker compose logs -f panel     # control panel + monitor logs
```

Open `https://DASHBOARD_DOMAIN` and log in with `ADMIN_EMAIL` and `ADMIN_PASSWORD`. Then:

1. Click your name (bottom left) → **Turn on two-factor login**, scan the QR code with Google
   Authenticator and save the recovery codes in your password manager.
2. Optionally change your password there too. (`ADMIN_PASSWORD` in `.env` stays the server key
   that scripts like `backup.sh` use.)
3. **Team** page: add accounts for other people, with the built-in Admin role or your own roles,
   and turn on **Require two-factor login for everyone** if others will log in.

Locked out (lost phone, forgotten password)? `./scripts/reset-login.sh you@example.com` on the server.

**No domain?** Leave `DASHBOARD_DOMAIN=localhost` and use an SSH tunnel:
`ssh -L 8080:127.0.0.1:8080 root@YOUR_DROPLET_IP`, then open http://localhost:8080.

## 6. Daily backups, with a copy off the server

`scripts/backup.sh` saves every database and all stored files to `/root/heaven/backups/<time>/`
(the last 7 days are kept). Backups on the droplet don't help if the droplet itself is lost, so
let it also upload an **encrypted** copy to DigitalOcean Spaces:

1. In DigitalOcean: **Spaces Object Storage → Create a Spaces Bucket**. Pick the droplet's region
   and a name like `heaven-backups`; keep it private.
2. **API → Spaces Keys → Generate New Key**. Copy the access key and the secret.
3. In `.env` on the server:

   ```
   BACKUP_S3_BUCKET=heaven-backups
   BACKUP_S3_ENDPOINT=syd1.digitaloceanspaces.com   # your region
   BACKUP_S3_ACCESS_KEY=...
   BACKUP_S3_SECRET_KEY=...
   ```

   `BACKUP_PASSPHRASE` is already filled in by `init-env.sh`. Files are encrypted with it **before**
   they leave the server (contents and file names), so DigitalOcean only stores noise.
   Without the passphrase they can't be decrypted, which is why `.env` belongs in your password manager.
4. Test it once, then schedule it:

   ```bash
   ./scripts/backup.sh               # ends with "encrypted copy uploaded to heaven-backups"
   crontab -e
   # add:
   15 3 * * * /root/heaven/scripts/backup.sh >> /var/log/heaven-backup.log 2>&1
   ```

Each upload is read back and checked. Off-server copies older than 30 days are deleted
(`BACKUP_OFFSITE_KEEP_DAYS`). Spaces costs $5/month for 250 GB.

Every backup shows up on the dashboard: the **Server** page shows when the last one ran, and
**Activity** lists each one, including failures (a failed backup also deletes its half-written folder).

**Restoring** is meant for a new or empty server, e.g. after the old droplet is lost. Restoring
on top of databases that are in use mixes old and new data.

```bash
# On the new server: install Docker, clone, then put your saved .env back in place.
docker compose up -d --build
./scripts/fetch-backup.sh                      # lists the off-server backups
./scripts/fetch-backup.sh 20260101T031500Z     # downloads and decrypts one into backups/
./scripts/restore.sh backups/20260101T031500Z
```

## 7. Logs and activity

- **Activity page** (dashboard): logins and wrong passwords, databases and buckets created or
  deleted, password and key changes, databases going down and coming back, disk or Redis memory
  filling up, backups and deploys. Kept for 180 days (`ACTIVITY_RETENTION_DAYS`) and survives restarts.
- **Container logs**: `docker compose logs -f panel` (or `postgres`, `mongo`, `redis`, `caddy`).
  Caddy logs every request to the dashboard and file API. Each container keeps at most
  3 × 10 MB of logs (`LOG_MAX_FILES`, `LOG_MAX_SIZE`), so logs can't fill the disk.
- **Server page**: disk, memory, swap, Redis memory, and the size of every database and bucket.
  A banner appears on every page when the disk or Redis memory is over 85% (Redis: 80%).

## Updating

```bash
cd ~/heaven
git pull
docker compose up -d --build
```

Your data lives in Docker volumes (`heaven_pgdata`, `heaven_mongodata`, `heaven_redisdata`, `heaven_files`) and survives updates
and restarts. **Don't run `docker compose down -v`**: `-v` deletes the volumes.

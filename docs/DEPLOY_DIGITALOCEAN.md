# Deploying Heaven on DigitalOcean

Takes about 15 minutes.

## 1. Create a droplet

- **Image:** Ubuntu 24.04 LTS
- **Size:** at least **2 GB RAM** (Basic, about $12/month). Postgres and MongoDB together need
  the memory. Use 4 GB if you'll have many databases or a lot of data.
- **Authentication:** SSH key
- Optional but recommended: turn on **Backups** (droplet snapshots). Uploaded files use the
  droplet's disk, so add a **Volume** if you'll store a lot of files or data.

## 2. Install Docker

```bash
ssh root@YOUR_DROPLET_IP
curl -fsSL https://get.docker.com | sh
```

## 3. Get the code and configure it

```bash
git clone https://github.com/<you>/project_on_the_heaven.git heaven
cd heaven
./scripts/init-env.sh            # detects the droplet's public IP; prints your admin password
nano .env                        # review the settings below
```

Settings to check in `.env`:

| Setting | Set it to |
|---|---|
| `PUBLIC_HOST` | Droplet IP, or a DNS name like `db.example.com` pointing to it |
| `DASHBOARD_DOMAIN` | e.g. `heaven.example.com` (A record → droplet IP). Gets HTTPS automatically. |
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

Open `https://DASHBOARD_DOMAIN` and log in with the admin password.

**No domain?** Leave `DASHBOARD_DOMAIN=localhost` and use an SSH tunnel:
`ssh -L 8080:127.0.0.1:8080 root@YOUR_DROPLET_IP`, then open http://localhost:8080.

## 6. Daily backups

```bash
crontab -e
# add:
15 3 * * * /root/heaven/scripts/backup.sh >> /var/log/heaven-backup.log 2>&1
```

Backups (databases **and** stored files) land in `/root/heaven/backups/` and the last 7 days are kept. Backups on the same
droplet don't protect you if the droplet dies, so also copy them off the server (DigitalOcean
Spaces, or `rsync` to another machine) or keep droplet Backups on.

Restore: `./scripts/restore.sh backups/<timestamp>`. Restoring is meant for a new or empty server,
e.g. after the old droplet is lost. Restoring on top of databases that are in use mixes old and new data.

## Updating

```bash
cd ~/heaven
git pull
docker compose up -d --build
```

Your data lives in Docker volumes (`heaven_pgdata`, `heaven_mongodata`, `heaven_files`) and survives updates
and restarts. **Don't run `docker compose down -v`**: `-v` deletes the volumes.

# CI/CD: test on every push, deploy after merge

```
push to claude/dev ─┐
pull request → main ┼──▶ CI ──▶ ① Build & unit tests ──▶ ② Integration & browser tests
push/merge to main ─┘                                            │
                                                                 ▼ only when CI passed on main
                                                        Deploy ──▶ back up ▸ upload ▸ rebuild ▸ health check
                                                                    (automatic rollback if unhealthy)
```

## 1. CI (`.github/workflows/ci.yml`)

Runs on every push to `claude/dev` or `main`, and on every pull request into `main`.

| Job | What it checks | Time |
|---|---|---|
| **Build & unit tests** | TypeScript type-check · dashboard scripts parse · shell scripts parse · deploy script tests · `docker-compose.yml` is valid · unit tests (Mongo command parser, file path safety, upload limits, signed links, encryption) | ~1 min |
| **Integration & browser tests** | Builds the real Docker image and starts PostgreSQL, MongoDB and the panel, then runs the API tests (logins, creating and isolating databases, app connections over TLS, query console, schema, storage, signed links, key rotation) and browser tests (logging in, creating a database, query console, tables, diagram, theme, storage, deleting) in Chromium | ~5 min |

On failure, the run shows the service logs, and screenshots of failed browser steps are attached
as the `e2e-screenshots` artifact.

Run the same tests locally:
```bash
cd control-panel
npm run test:unit                                    # no services needed
# with the stack running (docker compose up -d) and its .env loaded:
set -a; . ../.env; set +a
BASE_URL=http://localhost:8080 npm run test:integration
npx playwright install chromium && BASE_URL=http://localhost:8080 npm run test:e2e
bash ../scripts/tests/deploy-remote.test.sh          # deploy script, no server needed
```

### Make CI required before merging (recommended)
GitHub → **Settings → Branches → Add branch ruleset** (or *Add rule*) for `main`:
- **Require a pull request before merging**
- **Require status checks to pass** → add **Build & unit tests** and **Integration & browser tests**

After that, the merge button stays disabled until both pass.

## 2. Deploy (`.github/workflows/deploy.yml`)

Runs automatically when CI **passes on `main`**, which means after a PR is merged. It never runs for
pull requests or failed CI runs. It works with any Linux server you can SSH into (DigitalOcean,
Oracle Cloud, Hetzner, a home server…).

What happens on the server:
1. **Checks:** Docker, Docker Compose and rsync are installed, and the user can run Docker.
2. **Backup:** `scripts/backup.sh` dumps all databases and files, if the stack is already running.
3. **Snapshot:** the current code is copied to `.previous/` for rollback.
4. **Upload:** the new code is copied with rsync. Your `.env`, `backups/` and Docker volumes are never touched.
5. **Activate:** builds the new image while the old release keeps running, has Caddy load the new Caddyfile, then
   `docker compose up -d` restarts what changed and it waits for `/healthz`. While the dashboard restarts, Caddy
   holds each request for up to 30 seconds instead of failing it; after that it shows a "Heaven is updating" page.
6. **Rollback:** if the new version doesn't become healthy within about 3 minutes, the previous
   code is restored and restarted, and the deploy is marked as failed.

Until the secrets below exist, the Deploy workflow just shows a notice and skips, so it's safe to merge before
you have a server.

### One-time setup

**On the server** (once Docker is installed; see `docs/DEPLOY_DIGITALOCEAN.md` steps 1–2):
```bash
sudo usermod -aG docker $USER        # let your user run Docker (log out and back in)
sudo apt-get install -y rsync        # usually already installed
```

**Make a key just for deployments** (on your own computer):
```bash
ssh-keygen -t ed25519 -f heaven_deploy -N "" -C "github-actions-deploy"
ssh-copy-id -i heaven_deploy.pub YOUR_USER@YOUR_SERVER_IP     # or add the .pub line to ~/.ssh/authorized_keys
ssh-keyscan -H YOUR_SERVER_IP                                  # copy the output for DEPLOY_KNOWN_HOSTS
```

**Add repository secrets:** GitHub → **Settings → Secrets and variables → Actions → New repository secret**

| Secret | Value | Required |
|---|---|---|
| `DEPLOY_HOST` | Server IP or hostname | yes |
| `DEPLOY_USER` | SSH user, e.g. `root` or `ubuntu` | yes |
| `DEPLOY_SSH_KEY` | Full contents of the private key file `heaven_deploy` | yes |
| `DEPLOY_KNOWN_HOSTS` | Output of `ssh-keyscan -H YOUR_SERVER_IP` (pins the server's identity) | recommended |
| `DEPLOY_PATH` | Folder on the server, default `heaven` (in the user's home) | no |
| `DEPLOY_PORT` | SSH port, default `22` | no |

**First deploy:** run **Actions → Deploy → Run workflow**. The first run uploads the code and then
stops with *"No .env on the server yet"*, because secrets are never created by CI (they would show up in logs).
SSH in once and run:
```bash
cd ~/heaven && ./scripts/init-env.sh     # prints your dashboard password, so save it
nano .env                                 # PUBLIC_HOST, DASHBOARD_DOMAIN, *_BIND (see the deploy guide)
```
Then **Run workflow** again. From then on, every merge to `main` deploys by itself.

### Roll back or redeploy by hand
**Actions → Deploy → Run workflow** and enter a branch, tag or commit SHA (for example the last good
commit). A manual run deploys that version directly.

### Notes
- The repository is private: GitHub's free plan includes about 2,000 Actions minutes per month,
  and one CI run takes roughly 5–8 minutes.
- Two deploys never run at the same time, and a running deploy is never cancelled halfway.
- The deployed commit is recorded on the server in `~/heaven/.deployed-revision`.

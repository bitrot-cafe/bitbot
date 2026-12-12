# Deploying bitbot

Production runs the published image `ghcr.io/bitrot-cafe/bitbot:<version>`. The bot clones and manages
its plugin repos itself, in a mounted folder. The files here are templates for `/opt/bitbot` on the host.

## First install (Postgres)

```sh
sudo mkdir -p /opt/bitbot/{plugins/local,plugins/repos,public,config,pgdata,secrets} && cd /opt/bitbot
sudo cp <this repo>/deploy/compose.yaml .
sudo cp <this repo>/deploy/env.example .env && sudo chown root:docker .env && sudo chmod 660 .env

# Secrets: one file each, never in .env or the database.
pw=$(openssl rand -hex 24)
printf '%s' "$pw"                                        | sudo tee secrets/postgres_password >/dev/null
printf 'postgres://bitbot:%s@db:5432/bitbot' "$pw"       | sudo tee secrets/database_url     >/dev/null
printf '%s' '<the bot token>'                            | sudo tee secrets/bot_token >/dev/null
sudo chown root:docker secrets/* && sudo chmod 640 secrets/*  # readable by the containers, not by everyone

sudo chown -R 1000:1000 plugins public config            # the bot runs as uid 1000 (node)
sudo chmod 700 config                                    # plugin secrets live here
sudo cp <this repo>/permissions.example.yaml permissions.yaml   # who administers the bot; edit it (see below)
docker compose up -d && docker compose logs -f bot       # look for "Database: postgres", "applied 0001_init, 0002_plugins, 0003_plugin_ops, 0004_plugin_ids"
```

`permissions.yaml` (mounted read-only) lists who holds the bot roles: **root** (plugins, restarts, debug
mode) and **admin** (settings, status, audit log). The application owner is always root. Quote user IDs.
The bot reads it at startup, so restart after editing it. Then, as bot root in chat:

```
!root plugins list                                                # ping is enabled on a new bot
!root plugins add https://github.com/bitrot-cafe/bitbot-plugins   # makes its plugins available (as gh-bitrotcafe-bitbotplugins/...)
!root plugins enable whoami                                       # opt in, one plugin at a time
!admin config                                   # every settings scope; ⚠️ marks missing required ones
!admin config set core log_channel <channel id>
```

Adding a repo clones it and lists its plugins; it **enables nothing**. `enable` shows the plugin's
dependencies (if any), and ✅ approves and installs them and loads the plugin, without a restart. Which
repos and plugins are installed is kept in the database, not on disk: `plugins/repos/` is rebuilt from it
on every start (missing clones re-cloned, local changes discarded), so back up the database and `config/`, not that
folder. Put your own plugins in `plugins/local/<plugin>` and enable them as `local/<plugin>`.

**A plugin breaks the bot?** A plugin that crashes it 3 times within 10 minutes is disabled automatically,
and repeated crashes that can't be traced to a plugin start it in safe mode once (see the log channel). If
neither catches it: add `BITBOT_SAFE_MODE=true` to `.env`, `docker compose up -d` (the bot starts with no
plugins), `!root plugins disable <plugin>`, then remove `BITBOT_SAFE_MODE` and `up -d` again.

### Plugin config files (secrets and pins)

Plugins don't read the environment. A plugin's secrets (e.g. access-sync's Nextcloud app password) go in
its config file, `config/<id>.yaml`. The bot creates the file (mode 600) the first time it loads a plugin
that has settings, from the plugin's package.json, and never edits it afterwards:

```yaml
# Access Sync (access-sync) v1.0.0: settings that can't be set or seen from chat.
# Fill these in, then: !admin plugins start access-sync   (or restart the bot)
# Required: nextcloud_app_password.

# REQUIRED: The service user's app password.
nextcloud_app_password: ""
```

A plugin with a required setting that isn't set doesn't load; the log channel, `!admin plugins` and
`!root plugins info` say what's missing and where to set it. Fill it in, then `!admin plugins start <id>`.
Any other setting can be pinned there too (uncomment its line): a value in the file wins, and can't be
changed from chat. A change to the file applies at the plugin's next load (`start`), or at the next
restart for a plugin that's running. When a plugin update changes its settings, the bot writes the new
template next to yours as `config/<id>.example.yaml`.

`!admin config access-sync` shows secrets only as "(set)" / missing, never the value. Back up `config/`
with the database: it holds the secrets.

## Small install (SQLite)

For a small community, skip Postgres. In `compose.yaml`:
- delete the `db` service, `depends_on`, and the `database_url` / `postgres_password` secrets;
- mount `./data:/app/data` (`sudo mkdir data && sudo chown 1000:1000 data`).

The bot then keeps everything in `data/bitbot.db` (the default `BITBOT_DATABASE_URL`). Back it up by copying
that file while the bot is stopped.

## External Postgres

Already running Postgres elsewhere? Delete the `db` service, `depends_on` and the `postgres_password`
secret, and point `secrets/database_url` at it. On the database server:

```sql
CREATE ROLE bitbot LOGIN PASSWORD '<password>';
CREATE DATABASE bitbot OWNER bitbot;
```

and allow the bot's host in `pg_hba.conf` (e.g. `hostssl bitbot bitbot <bot host ip>/32 scram-sha-256`),
then reload Postgres.

**TLS:** node-postgres treats `sslmode=require` as `verify-full`, so it checks the certificate against the
host name. Use `?sslmode=verify-full` if the certificate is publicly trusted (e.g. Let's Encrypt) for the
name in the URL, or `?sslmode=no-verify` to encrypt without checking it:

```
postgres://bitbot:<password>@psql.example.internal:5432/bitbot?sslmode=no-verify
```

If the host name only resolves on the host (`/etc/hosts`), add it to the bot's `extra_hosts:` in `compose.yaml`.

## Running as another user

The image runs as uid 1000 (`node`). To use another uid, set `user: "<uid>:<gid>"` on the bot service,
`chown` the writable mounts (`plugins`, `public`, `data`) to it, and set `HOME: /tmp` under
`environment:` (npm needs a writable home to install plugin dependencies).

## Moving between SQLite and Postgres

The schema is the same on both, and `db:copy` moves the data. Stop the bot first; the target must be empty
(it's migrated automatically):

```sh
docker compose stop bot
docker compose run --rm --no-deps -v ./data:/app/data bot \
  node --import tsx src/db/copy.ts --from sqlite:data/bitbot.db --to "$(sudo cat secrets/database_url)"
# then switch compose.yaml to the Postgres setup above and `docker compose up -d`
```

It works the other way round too (`--from postgres://… --to sqlite:…`). It refuses a non-empty target,
copies in one transaction, and checks row counts.

## Updating

- **Core:** tag a release in this repo (`git tag -a v0.7.0 -m … && git push origin v0.7.0`). CI publishes
  `ghcr.io/bitrot-cafe/bitbot:0.7.0`. Bump the tag in `compose.yaml`, then `docker compose pull && docker compose up -d`.
  Database migrations run automatically at startup (on SQLite and Postgres alike).
  With Podman's `podman-compose` and a floating tag (`:0`), recreate explicitly: `pull && down && up -d`.
- **Settings:** `!admin config` (persisted in the database; no restart, except where marked).
- **Plugins:** `!root plugins update` (all repos) or `!root plugins update <repo>`. It shows the new
  commits and any changed dependencies; ✅ applies (and approves) them and restarts.
  `!root plugins repos` shows what's installed; `!root plugins remove <repo>` uninstalls.
- **Who administers the bot:** edit `permissions.yaml`, then `docker compose restart bot`.

## Security

Bot root can make the bot download and run code from any HTTPS git repo, and plugins run with the bot's
token, its secrets and its database. Give root only to people who already have access to the host, and only
add repos you trust. Every add, update, remove and restart is posted to the log channel and recorded in the
audit log (`!admin audit`). Admins can't install code or change root-only settings; they can start and stop enabled plugins (a stop restarts
the bot), except ones root protected. `permissions.yaml` is
mounted read-only, so nothing in chat can change who holds a role.

## SELinux

If the host enforces SELinux **and** the container runtime labels mounts (Podman; Docker with
`selinux-enabled`):
- add `:z` to the plugin, public, data and permissions mounts in `compose.yaml` (e.g. `./plugins/repos:/app/plugins/repos:z`,
  `./permissions.yaml:/app/permissions.yaml:ro,z`), and
  `:Z` to `./pgdata:/var/lib/postgresql/data:Z`;
- relabel the secrets folder once, since compose file secrets aren't relabelled automatically:
  `sudo chcon -R -t container_file_t secrets`.

Without these, the containers get "Permission denied" reading their mounts and secrets.

## Image access

GitHub Container Registry packages start **private**. Either make `bitbot` public (GitHub → bitrot-cafe →
Packages → bitbot → Package settings → Change visibility), or `docker login ghcr.io` on the host with a
token that has `read:packages`.

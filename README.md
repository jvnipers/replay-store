# KZ replay store

HTTP replay store for cs2kz servers, implementing cs2kz-metamod's `docs/replay-store.md` including the query endpoint.

## Running

```sh
cp .env.example .env
mkdir -p data && sudo chown 1000:1000 data
docker compose up -d --build
```

Without Docker: Node 22.13+, `npm ci --omit=dev`, `npm start`, which reads `.env`. An empty value means the default.

| Variable        | Default             |                          |
| --------------- | ------------------- | ------------------------ |
| `MAX_REPLAY_MB` | `512`               | larger uploads get `413` |
| `DATA_DIR`      | `./data`            |                          |
| `HOST`, `PORT`  | `127.0.0.1`, `3100` |                          |

Put it behind a TLS reverse proxy that allows large, slow uploads:

```nginx
location / {
    proxy_pass http://127.0.0.1:3100;
    client_max_body_size 512m;
    proxy_request_buffering off;
    proxy_read_timeout 30m;
    proxy_send_timeout 30m;
}
```

## Tokens

One per game server, stored hashed in `data/tokens`. Changes apply without a restart.

```sh
docker compose exec replay-store node src/tokens.js add <server name>   # prints the auth value once
docker compose exec replay-store node src/tokens.js remove <server name>
docker compose exec replay-store node src/tokens.js list
```

Without Docker: `npm run tokens -- add <server name>`, and so on.

## Game server config

```text
"replays"
{
    "store"
    {
        "uploadUrl"      "https://replays.example.com/replays/{id}"
        "downloadUrl"    "https://replays.example.com/replays/{id}"
        "queryUrl"       "https://replays.example.com/replays"
        "auth"           "<printed by tokens.js add>"
        "includeGlobal"  "true"
    }
}
```

## Endpoints

| Request                     | Answer                                                                          |
| --------------------------- | ------------------------------------------------------------------------------- |
| `PUT /replays/{id}`         | `201` stored, `409` exists, `400` not a replay, `413`, `401`                    |
| `GET`, `HEAD /replays/{id}` | `200` file, `404`                                                               |
| `GET /replays?...`          | query endpoint                                                                  |
| `GET /health`               | `200`, `503` if `data` is read-only or has under `MAX_REPLAY_MB` free; no token |

Any path ending in `/{id}` or `/{id}.replay` works, such as the plugin docs' `/kz/{map}/{id}.replay`.
Every token can upload and read every replay. Stored replays are never overwritten.

## Storage

`data` must be one filesystem with hard links (ext4, xfs). The store refuses to start on separate mounts for `data/replays` or `data/tmp`, or on most network and FUSE filesystems.

Back up `data/replays` and `data/tokens`. `data/catalog.db` is synced with them at every start; losing it only resets deletion grace periods and which token uploaded each replay. To rebuild it, delete it with its `-wal` and `-shm` files while the store is stopped.
After restoring a backup or adding or deleting replay files by hand, restart the store or run:

```sh
docker compose exec replay-store node src/reindex.js
```

A replay file must be `data/replays/<last 2 characters>/<lowercase uuid>.replay`. Reindex lists and ignores `.replay` files named or placed otherwise, and files with unreadable headers, and then exits with status 1.

## Retention

Off by default because deletes can't be undone: `RETENTION=true`.
Applies the rules of cs2kz-metamod's `docs/replay-retention.md`, with its defaults, to the replays of all servers together: database mode with `CS2KZ_DATABASE_URL`, files mode without.

At startup and every 15 minutes after, replays the rules drop are marked and replays kept again are unmarked. Replays marked for `ARCHIVE_RETENTION_MINUTES` are deleted. Each sweep that changes anything logs how many replays it marked, unmarked and deleted: check it after setup, while marked replays can still be saved.

| Variable                    | Plugin option                  | Default |                             |
| --------------------------- | ------------------------------ | ------- | --------------------------- |
| `CS2KZ_DATABASE_URL`        | `db`                           |         | database mode               |
| `MAX_RUNS_PER_GROUP`        | `disk/maxRunsPerGroup`         | `3`     | minimum 1                   |
| `MAX_JUMPS_PER_CATEGORY`    | `disk/maxJumpsPerCategory`     | `3`     | files mode only             |
| `MAX_MANUAL_SAVES`          | `maxManualSaves`               | `2`     | files mode only             |
| `ARCHIVE_RETENTION_MINUTES` | `disk/archiveRetentionMinutes` | `2880`  | 0 = by the sweep that marks |

Match the game servers' values, so replays their menus show aren't deleted.

### Database mode

`CS2KZ_DATABASE_URL=mysql://user:password@host:3306/cs2kz` (MySQL or MariaDB).
Percent-encode the password; over the internet add `?ssl={"rejectUnauthorized":true}`.
The user needs `SELECT` on `Times`, `Jumpstats`, `ManualReplays` and `Bans`.
In Docker, `127.0.0.1` is the container: use the host's address or `network_mode: host`.

A replay is kept while the database references it, using the plugin's queries: a kept `Times` row, a `Jumpstats` row, a `ManualReplays` row, or a `Bans.ReplayUUID`.
Nothing is marked or deleted while the database is unreachable. Replays uploaded in the last 15 minutes wait, since servers can write rows after uploading.

**Every server using the store must write to this database.** Replays from servers on another database, SQLite or none have no rows and are all deleted.

### Files mode

| Type    | Kept                                                                                          |
| ------- | --------------------------------------------------------------------------------------------- |
| Run     | no styles, and the player's N fastest or N fastest without teleports per map, course and mode |
| Jump    | the player's N longest or N best block jumps per jump type and mode                           |
| Manual  | the player's `MAX_MANUAL_SAVES` newest                                                        |
| Cheater | always                                                                                        |

Players are grouped by SteamID; names compare ignoring ASCII case, like the plugin; ties keep the older replay.

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md).

# tmt queue inspector

A read-only browser UI for the agent task queue and the tunnel request log. It opens a copy of `agent_queue.db` in the browser with [sql.js](https://sql.js.org/) (SQLite compiled to WebAssembly). Nothing is sent to a server, and the app never writes to the database.

It is a development tool. It binds to `127.0.0.1` only and has no authentication.

## Run

From the repo root:

```bash
npm run inspector
# http://127.0.0.1:5173
```

Or from this directory:

```bash
npm install
npm run dev        # Vite dev server on 127.0.0.1:5173 (strictPort)
npm run build      # tsc -b && vite build, output in dist/ (gitignored)
npm run preview    # serve the built app on 127.0.0.1:5173
```

## Load a database

The header has three ways to load data:

| Control | What it does |
| --- | --- |
| **Open file** | Opens a `.db` file from disk through the file picker. Use this for any copy of the database. |
| **Load default** | Fetches `sqlite_data/shared/agent_queue.db` from the repo through the Vite dev server (`/sqlite_data/...`). Requires `npm run dev`. |
| **Reload** | Re-reads the last file or default you loaded. |

The header then shows the file name, its size, and row counts for `agent_tasks`, `tunnel_hits`, and `tunnel_ips`.

### The file is a snapshot

The app reads only the `.db` file. SQLite in WAL mode keeps recent writes in `agent_queue.db-wal` until a checkpoint copies them into the main file. Writes that are still in the `-wal` file do not show up in the inspector.

To include them, checkpoint the database first (safe while the queue is running):

```bash
sqlite3 sqlite_data/shared/agent_queue.db "PRAGMA wal_checkpoint(TRUNCATE);"
```

Then load the file again with **Open file**. Use **Open file** rather than **Reload** after the file changes on disk. The browser may still hold a handle to the old file contents.

## Date range

Every view shares one time filter, shown at the top of each page. It compares the stored SQLite UTC timestamps (`created_at` for tasks and aggregates, `created_at` for tunnel hits, `last_seen` for tunnel IPs).

- **From / To** set the bounds. Values are UTC, not local time.
- **All time** removes both bounds.
- **Last 7 days** resets to the default window.

The range is stored in the URL, so a view can be bookmarked or shared:

- `?from=2026-11-24 16:54:00&to=2026-12-01 16:54:00` (also accepts the `T` form from the inputs)
- `?range=all` for all time
- No range parameters: the app adds the last 7 days on first load.

## Pages

| Route | Contents |
| --- | --- |
| `/tasks` | Paginated `agent_tasks` list (50 rows per page by default). Filters: status, project, author, action. Click a row to open a drawer with the full payload and context JSON. |
| `/agg/by-author` | Task counts, status counts, and token totals grouped by issue author, with a daily timeline. |
| `/agg/by-action` | The same rollup grouped by action (`agent:plan`, `agent:execute`, and so on). |
| `/tunnel/hits` | Every request the tunnel listener saw. Filters: reason, IP. |
| `/tunnel/ips` | Per-IP rollup of tunnel traffic. Can be limited to IPs with unusual hits. |

Filter values are stored in the URL, like the date range.

### Token totals

Token counts come from the `token_usage` column on `agent_tasks`. The queue stores only the latest attempt's usage, so each task's totals reflect its most recent run. If the loaded database predates the migration, the header shows a warning and token totals read as zero.

### Author

Author comes from `context.issue.author`. Tasks without one are grouped as `(unknown)`.

## Layout

```
src/
  App.tsx                  routes, theme, DbProvider
  db/
    client.ts              sql.js load (file or URL), exec, rowsFromResult
    DbContext.tsx          load state, counts, Open file / Load default / Reload
    queries.ts             SQL for lists, aggregates, timelines, tunnel tables
    schema.ts              detects optional columns (token_usage) and builds SQL fragments
    parse.ts               maps raw rows to typed objects
  hooks/useDateRange.ts    date range state backed by URL params
  lib/dateRange.ts         SQLite datetime <-> datetime-local conversion, URL read/write
  layout/                  app shell, header, date range bar
  pages/                   one component per route
  components/              DataTable, JsonViewer, status chips, timeline chart
  types.ts                 shared types and NAV_ITEMS
```

## Notes

- sql.js holds the whole database in memory. It works well for databases up to roughly 50 to 100 MB.
- `vite.config.ts` serves `../sqlite_data` at `/sqlite_data/` for **Load default** only. The path is checked so requests cannot leave that directory.
- The Vite config includes sql.js and its WebAssembly file explicitly. Keep those settings if you upgrade sql.js.
- The schema of `agent_tasks` and the tunnel tables is defined in `db/schema.sql` at the repo root. The inspector queries those columns directly.

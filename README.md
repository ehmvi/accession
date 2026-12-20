# accession

An [MCP](https://modelcontextprotocol.io) server with one tool, `add_to_library`.
Your agent finds a book or paper with [libgen-mcp](https://github.com/jmrplens/libgen-mcp),
calls `add_to_library`, and the checked file lands in the import folder of your
self-hosted ebook library: BookOrbit, Calibre-Web Automated, BookLore, Kavita,
Komga, or anything else that imports from a folder.

## Why this exists

`libgen-mcp` works well as a shared HTTP server, but over HTTP its `download`
tool **cannot save a file** — it only returns a link. That link does not put a
book into a library running on another machine, and some sources' links
(`libgen.li`) only work inside `libgen-mcp`'s own downloader (a plain fetch gets
an empty nginx page). Agents could find and read books, but not shelve them.

Accession closes that gap: it runs on the library's server, invokes `libgen-mcp`
over stdio to download locally, checks the file, and puts it where the library
imports from.

```
agent ──search──────────▶ libgen-mcp            (finds the md5 or doi)
agent ──add_to_library──▶ accession ──stdio──▶ libgen-mcp download, on your server
                              │
                              └─ checks the file, moves it into the import folder
```

## add_to_library

* Takes the `md5` of a book (from `libgen-mcp`'s `search`), the `doi` of an
  article, or an `isbn` (for openly licensed books).
* Runs `libgen-mcp` over stdio on the server, using its mirrors, failover and
  md5 check.
* Reads the format from the file's first bytes (`pdf`, `epub`, `mobi`, `azw3`,
  `djvu`, `fb2`, `cbz`, `cbr`). An error page saved as `book.pdf` is refused and
  removed rather than filed.
* Stages downloads in a hidden folder (`<inbox>/.accession/`) and moves the
  finished file into the inbox in one step (hard link on the same filesystem, or
  copy to a hidden `.part` file then rename across filesystems), with mode
  `0644`. The library never sees half a file.
* Never overwrites an existing file: a second copy becomes `Title (2).epub`.
* Waits up to 40 s (`ACCESSION_WAIT_SECONDS`), then answers "still downloading"
  while the transfer finishes in the background and appears on its own. Abandons
  transfers after 20 minutes (`ACCESSION_TIMEOUT_MINUTES`) and runs at most 2 at
  once (`ACCESSION_MAX_CONCURRENT`).
* Speaks stateless streamable HTTP with JSON answers at `/`. `GET /health`
  returns `{"status":"ok", ...}` and stays open without a token, for
  healthchecks.

## Docker

Prebuilt images (`amd64` and `arm64`) include the `libgen-mcp` binary, so
nothing else is needed:

```yaml
services:
  accession:
    image: ghcr.io/ehmvi/accession:0.1
    restart: unless-stopped
    user: "1000:1000"            # the owner of your library folder
    environment:
      - ACCESSION_LIBRARY_NAME=BookOrbit library
      - ACCESSION_LIBRARY_URL=https://books.example.org/
    ports:
      - "127.0.0.1:8080:8080"
    volumes:
      - /path/to/import-folder:/inbox
    read_only: true
    tmpfs: [/tmp]
```

A fuller example is in [`compose.example.yml`](compose.example.yml).

Mount the folder your library imports from at `/inbox`:

| Library | Folder | What happens next |
|---|---|---|
| [BookOrbit](https://bookorbit.app) | the Library Dock (`BOOK_DOCK_PATH`) | the book waits for review in the app |
| [Calibre-Web Automated](https://github.com/crocodilestick/Calibre-Web-Automated) | the folder mounted at `/cwa-book-ingest` | CWA imports it (and converts it if set to) |
| [BookLore](https://github.com/booklore-app/booklore) | the folder mounted at `/bookdrop` | it waits in the BookDrop for review |
| Kavita, Komga, Audiobookshelf | a library folder | it shows up at the next scan |

If your library reacts to hidden files, set `ACCESSION_STAGING` to a folder
outside the inbox on the same filesystem so the final move stays a single step.
On another filesystem, the file is copied to a hidden temporary name in the
inbox and then renamed.

## Clients

Accession listens at `/` (`http://127.0.0.1:8080/` with the compose file above,
or your reverse proxy, Tailscale or WireGuard address). Register `libgen-mcp` in
the same client — local stdio or shared HTTP — so the agent can search first.

```sh
# Claude Code
claude mcp add --transport http --scope user accession https://accession.example.org/

# Codex (~/.codex/config.toml)
[mcp_servers.accession]
url = "https://accession.example.org/"
```

Cursor (`~/.cursor/mcp.json`) and most JSON-configured clients:

```json
{ "mcpServers": { "accession": { "url": "https://accession.example.org/" } } }
```

With `ACCESSION_TOKEN` set, add `Authorization: Bearer <token>` (in Claude Code:
`--header "Authorization: Bearer <token>"`).

## Configuration

| Variable | Default | Description |
|---|---|---|
| `ACCESSION_INBOX` | `/inbox` in the image | The import folder. Required outside the image. |
| `ACCESSION_STAGING` | `<inbox>/.accession` | Where `libgen-mcp` saves before the move. Emptied at start. |
| `ACCESSION_LIBRARY_NAME` | `library` | Named in the tool description and replies, e.g. `BookOrbit library`. |
| `ACCESSION_LIBRARY_URL` | | Returned to the agent so it can tell you where to review the book. |
| `ACCESSION_TOKEN` | | If set (16+ characters), every request to `/` needs `Authorization: Bearer <token>`. |
| `ACCESSION_HOST` / `ACCESSION_PORT` | `0.0.0.0` / `8080` in the image | Listen address and port (`127.0.0.1` / `8080` outside the image). |
| `ACCESSION_WAIT_SECONDS` | `40` | Seconds a call waits before answering "still downloading". |
| `ACCESSION_TIMEOUT_MINUTES` | `20` | Minutes before a download is abandoned. |
| `ACCESSION_MAX_CONCURRENT` | `2` | Downloads at once; further calls are refused until one ends. |
| `LIBGEN_MCP_BIN` | `/usr/local/bin/libgen-mcp` in the image | The `libgen-mcp` binary (`libgen-mcp` outside the image). |
| `LIBGEN_MCP_*` | | Passed through to `libgen-mcp`: `LIBGEN_MCP_UNPAYWALL_EMAIL`, `LIBGEN_MCP_CORE_KEY`, `LIBGEN_MCP_SOURCES`, ... See its [configuration reference](https://github.com/jmrplens/libgen-mcp/blob/main/docs/configuration.md). |

## Security notes

* **There is no authentication unless you set `ACCESSION_TOKEN`.** Anyone who
  can reach the port can make your server download files. Keep it on
  `127.0.0.1`, a VPN or a private network, or set a token.
* Requests carrying an `Origin` header are refused (`403`), so a web page in
  your browser cannot call it, even on `localhost`.
* The caller passes only an identifier (`md5`, `doi` or `isbn`), never a URL or
  a path: it cannot make the server fetch an arbitrary address or write outside
  the inbox.
* The image runs as uid `1000`, without capabilities, and works with a read-only
  root.

## Legal

Accession only moves files that `libgen-mcp` downloads. Which sources
`libgen-mcp` uses is up to you: some of them, including Library Genesis and
Sci-Hub, may host copyrighted works, and downloading from them may be illegal
where you live. To use only open-access sources (Unpaywall, OpenAlex, arXiv,
Europe PMC, CORE, OAPEN, and others), set `LIBGEN_MCP_SOURCES`; `libgen-mcp`'s
documentation lists them.

## Requirements

Docker (`ghcr.io/ehmvi/accession:0.1`, `amd64` and `arm64`), or Node 22 or later
with no dependencies. The image copies `libgen-mcp` from
`ghcr.io/jmrplens/libgen-mcp`; bump its tag in [`Dockerfile`](Dockerfile) to
follow its releases.

```sh
npm test                 # node --test, offline: test/fixtures/fake-libgen.js stands in for libgen-mcp
ACCESSION_INBOX=./inbox LIBGEN_MCP_BIN=/path/to/libgen-mcp npm start
```

## License

MIT. The image also contains `libgen-mcp`, under its own MIT license
([`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)).

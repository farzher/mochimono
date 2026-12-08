# Mochimono release builds

Mochimono has two release targets: a portable desktop Agent and a lightweight VPS server. Build the Agent on the same OS/architecture it will run on because it includes native media and peer-to-peer modules. The server has no npm runtime dependencies, but its release still includes the exact Node runtime used to build it, so build it for the target Linux architecture.

## Portable Agent

From a Git checkout on the build machine, use Node 22.16 or newer and run:

```sh
npm run release:agent
```

The build recreates `dist/agent`, copies only tracked runtime source and assets, and installs the locked production dependencies directly into it. It does not copy local libraries, settings, backup folders, or development data.

### Windows

Build on Windows using the system .NET Framework compiler. `dist/agent` contains `Mochimono.exe`, the bundled Node runtime, and the Agent with its production dependencies.

Zip the **contents of `dist/agent` together**. The recipient extracts the ZIP and double-clicks `Mochimono.exe`. It starts the Agent without a console, opens it in the default browser, and adds a notification-area icon. The icon menu opens the Agent or Library, or quits the launcher and stops the Agent. Double-clicking the executable again reopens the Agent without starting another copy.

No installer or separate Node/npm installation is required on the recipient PC. Keep the extracted files together. User settings and caches are stored in the per-user Mochimono config directory, not beside the executable.

A release should be rebuilt on each target OS/architecture instead of copying `node_modules` between platforms.

## VPS server

By default the VPS is a storage/catalog service. CPU-heavy work belongs to the Agent:

- image and HEIC decoding happens on the Agent
- video frame extraction happens on the Agent
- thumbnail WebP encoding happens on the Agent
- Squishing/transcoding happens on the Agent
- the server only stores finished thumbnails/renditions and streams their bytes unchanged

Cloud browsing uses stored previews and prefers a stored Squished rendition when available. The browser doesn't download originals to make thumbnails. The Agent uploads previews during sync; once stored, those previews and Cloud copies are available without the Agent running.

To backfill missing previews or support uploads made without an Agent, optionally install FFmpeg with WebP encoding and set `MOCHIMONO_THUMB_FFMPEG=/usr/bin/ffmpeg`. The server then runs one bounded background job at a time, never in a browse request. Supported formats depend on the installed FFmpeg. Leave it unset on a small VPS if the Agent can generate the previews.

Build the server release from a Git checkout on Linux for the target architecture. No dependency install is needed for the server target:

```sh
npm run release:server
```

The finished directory is `dist/server`. It contains its own Node runtime and **no npm runtime dependencies**: no `sharp`, `heic-decode`, `ffmpeg-static`, or `node-datachannel`. Building the server therefore does not install native media packages at all.

No Node/npm installation is required on the VPS after the release directory has been built. A typical Debian/Ubuntu deployment from inside the extracted server release is:

```sh
sudo useradd --system --home /var/lib/mochimono --shell /usr/sbin/nologin mochimono
sudo mkdir -p /opt/mochimono /var/lib/mochimono
sudo cp -a . /opt/mochimono/
sudo chown -R root:root /opt/mochimono
sudo chown -R mochimono:mochimono /var/lib/mochimono

sudo cp deploy/mochimono.env.example /etc/mochimono.env
sudo chmod 600 /etc/mochimono.env
sudo editor /etc/mochimono.env

sudo cp deploy/mochimono.service /etc/systemd/system/mochimono.service
sudo systemctl daemon-reload
sudo systemctl enable --now mochimono
```

Generate a long random `MOCHIMONO_TOKEN`; do not use the example value. Keep `MOCHIMONO_DATA=/var/lib/mochimono`. The service binds to `127.0.0.1:8642` by default so it is not directly exposed to the Internet.

The low-resource example also sets `MOCHIMONO_SCRUB_DAYS=0`. That disables scheduled full-object integrity scans, which can otherwise consume substantial disk bandwidth and CPU on a tiny VPS. Manual integrity verification remains available, and scheduled scrubbing can be enabled later if the server has enough headroom.

### Nginx

Install Nginx, copy/adapt `deploy/nginx.conf` inside the Nginx `http` context (the normal Debian/Ubuntu `sites-enabled` location is fine), set your real `server_name`, then add TLS with your normal certificate tooling.

The example deliberately disables request/response buffering for the Mochimono upstream. Large object uploads and downloads therefore stream through Nginx instead of being duplicated into proxy temp files or buffered in RAM. The upgrade headers also allow protocols that use HTTP connection upgrades.

### Small VPS resource profile

The supplied systemd unit is aimed at a small 1 GB-class VPS:

- Node old-space capped at 256 MB
- soft service pressure at 256 MB
- hard service memory ceiling at 384 MB
- no image/video processing on the VPS unless the optional thumbnail worker is enabled
- scheduled full-object scrubbing disabled by default
- one CPU worth of quota
- automatic restart on failure
- persistent writes restricted to `/var/lib/mochimono`

SQLite uses WAL + `synchronous=NORMAL`, and object/thumbnail bytes are streamed from disk. Normal server work should therefore mostly be SQLite queries plus file/network I/O rather than CPU-heavy media work.

## Pre-release data contract

This remains pre-release software. Disposable Agent/browser caches are reset when their schema changes instead of being migrated.

The server is different: stored server data is never silently deleted. If an incompatible development-era `catalog.sqlite` is found, the server exits with a clear message. Move/clear the old `MOCHIMONO_DATA` directory and re-import into the current schema rather than carrying development migrations into the release design.

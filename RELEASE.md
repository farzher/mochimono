# Mochimono release builds

Mochimono has two release targets: a portable desktop Agent and a lightweight VPS server. Build the Agent on the same OS/architecture it will run on because it includes native media and peer-to-peer modules. The server has no npm runtime dependencies, but its release still includes the exact Node runtime used to build it, so build it for the target Linux architecture.

## Portable Agent

From a Git checkout on the build machine, use Node 22.16 or newer and run:

```sh
npm run release:agent
```

The build recreates `dist/agent`, copies only tracked runtime source and assets, and installs the locked production dependencies directly into it. It does not copy local libraries, settings, backup folders, or development data.

### Windows

Build on Windows using the system .NET Framework compiler. The build stops processes running from this checkout’s `dist/agent` before replacing it, then opens the new `Mochimono.exe` on success. It leaves other installs and development processes alone. `dist/agent` contains the executable, the bundled Node runtime, and the Agent with its production dependencies.

Zip the **contents of `dist/agent` together**. The recipient extracts the ZIP and double-clicks `Mochimono.exe`. It starts the Agent without a console, opens it in the default browser, and adds a notification-area icon. Double-click the tray icon to open the local Library. The right-click menu has Open, Backup, and Quit. Backup opens folder and backup management; Quit stops the Agent. Double-clicking the executable again reopens the Library without starting another copy.

No installer or separate Node/npm installation is required on the recipient PC. Keep the extracted files together. Agent settings are stored in the per-user Mochimono config directory, not beside the executable. Browser folders are stored in the browser for the Agent URL. The normal Agent uses `http://127.0.0.1:8646`, separate from `npm run dev` on port `8643`.

A release should be rebuilt on each target OS/architecture instead of copying `node_modules` between platforms.

## Optional S3 original storage

Build with `MOCHIMONO_BUILD_S3=1 npm run release:server` (or `MOCHIMONO_BUILD_S3=1 ./update`). This includes the locked AWS SDK only in the S3 server build. For a source checkout run `npm ci --prefix lib/s3 --ignore-scripts`. The default server build and Agent do not need the SDK.

Use a private, versioned bucket with HTTPS, path-style addressing, multipart uploads, conditional reads and byte ranges. Supply the `MOCHIMONO_S3_*` settings in `deploy/mochimono.env.example` through the protected service environment. Allow Get/Put/DeleteObject and multipart operations under `mochimono/` only. Expire incomplete multipart uploads, but never auto-expire live original keys. Do not change the bucket, region, endpoint or remove configuration after enabling: the SSD becomes a partial cache. There is no automatic reverse migration.

The library worker streams one upload at a time, including existing inventory. A pack closes at rotation or after one idle minute. Transfers retry from the beginning of the object after interruption, when the library worker is running. Each object is read back and SHA-256 checked before it becomes eligible for eviction. Budget for that return traffic. A conditional HEAD checks the verified ETag and length before SSD eviction. The server keeps a free-space reserve (default 10 GiB); new writes that would exhaust it get HTTP 507. Leave room for concurrent workers, SQLite, thumbnails and the largest import. User quota counts originals even after eviction.

Cold reads stream only the requested range. Full reads up to 128 MiB can refill the cache with spare space. Catalogs, thumbnails and renditions stay local. A storage outage can interrupt cold reads but not local ones. `/api/stats` includes `s3.pending`, `lastUpload`, `lastError` and `checkpoint` (timestamps in ms). The primary copy in protection detail has `s3Verified`. A local receipt is not S3 confirmation; the two tiers count as **one** storage location.

When idle and caught up, the worker attempts a daily metadata checkpoint under `mochimono/<library-generation>/metadata/<date>/<id>/`. Only `complete.json` marks a set complete; it lists keys, lengths and SHA-256 digests for the catalog, receipts, logical media ledger and tier index. Set retention for metadata and noncurrent versions together. Old checkpoints can reference since-deleted originals. Preserve version history and keep independent backups, including hosted accounts, previews and renditions. Checkpoints are not a complete server backup or automatic restore.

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
tar -C dist/server -czf mochimono-server.tar.gz .
scp mochimono-server.tar.gz youruser@yourserver:~/
```

Build on a compatible Linux distribution as well as the matching architecture. Extract the archive on the target host into a fresh directory before running the install commands below. The finished build directory is `dist/server`. It contains its own Node runtime and **no npm runtime dependencies**: no `sharp`, `heic-decode`, `ffmpeg-static`, or `node-datachannel`. Building the server therefore does not install native media packages at all.

No Node/npm installation is required on the VPS after the release directory has been built. A typical Debian/Ubuntu deployment from inside the extracted server release is:

```sh
sudo useradd --system --home /var/lib/mochimono --shell /usr/sbin/nologin mochimono
sudo install -d -m 0755 /opt/mochimono
sudo cp -a . /opt/mochimono/
sudo chown -R root:root /opt/mochimono
sudo install -d -m 0700 -o mochimono -g mochimono /var/lib/mochimono

sudo install -m 0600 deploy/mochimono.env.example /etc/mochimono.env
sudoedit /etc/mochimono.env

sudo cp deploy/mochimono.service /etc/systemd/system/mochimono.service
sudo systemctl daemon-reload
sudo systemctl enable --now mochimono
```

Set `MOCHIMONO_ORIGIN` to the exact HTTPS URL (no trailing slash) and set a strong `MOCHIMONO_ADMIN_PASSWORD` before the first start. Keep `MOCHIMONO_DATA=/var/lib/mochimono`. The gateway listens only on loopback. The production release does not use the development `MOCHIMONO_TOKEN` or `MOCHIMONO_PASSWORD`.

Sign in at the HTTPS hostname with the bootstrap admin credentials. The login opens `/admin`; create library accounts there, set storage limits, reset passwords, disable accounts, or revoke sessions. Admin has no media library or Agent login. After the first login remove `MOCHIMONO_ADMIN_USERNAME` and `MOCHIMONO_ADMIN_PASSWORD` from `/etc/mochimono.env` and restart; the account is already stored. Editing bootstrap variables does not reset an existing admin. Each user should use a separate OS login or Agent profile; the Agent is a local app with its own persistent library and settings.

### Updating from a VPS checkout

After the first install, pull once to get the update script, then run `./update` from the checkout. For later updates, just run `./update`.

Updating from a checkout requires Node.js 22.16+ and npm. If they aren't on `PATH`, `./update` loads the current user's `nvm` default. To set that default, run `nvm install --lts` and `nvm alias default 'lts/*'` once as the user that will run the update.

The script pulls fast-forward only and builds before stopping the service, then copies the release into `/opt/mochimono` and starts the service. It leaves `/var/lib/mochimono`, `/etc/mochimono.env`, and the installed systemd and Nginx configuration alone. It copies over the existing release, so files removed from the build are not removed from `/opt/mochimono`.

### Data and limits

- `accounts.sqlite` holds accounts, scrypt password hashes, and hashed session tokens. Back it up along with `libraries-v5/`, including its `.format` marker. Stop Mochimono or use a coordinated snapshot that includes the SQLite sidecar files. Keep backups outside the host's shared data volume.
- `libraries-v5/<account-id>/` holds a private SQLite catalog, packs and receipts, loose objects, renditions, and thumbnails. Library processes are accessed over private local sockets, not public ports. They run under the Mochimono service account, not separate Linux users. Do not point a development or second server process at these directories.
- Account limits cover the bytes kept in media files, plus space reserved for in-flight media writes. They do not include catalog metadata, database journals, catalog exports, logs, or filesystem overhead. A lower limit does not delete existing files. Put `/var/lib/mochimono` on a separate filesystem or give it an OS-enforced quota so it cannot fill Nextcloud's disk. Leave room for metadata and maintenance.
- Library accounts start empty. A single-account development catalog is not opened or migrated by the production gateway. Start with a fresh data directory and re-import from the original files or a backup.

The low-resource example also sets `MOCHIMONO_SCRUB_DAYS=0`. That disables scheduled full-object integrity scans, which can otherwise consume substantial disk bandwidth and CPU on a tiny VPS. Manual integrity verification remains available, and scheduled scrubbing can be enabled later if the server has enough headroom.

### Nginx

Use the reverse proxy already serving Nextcloud. Add Mochimono as a separate HTTPS hostname, not a path under Nextcloud. For Nginx, adapt `deploy/nginx.conf` as a new site with your hostname and certificate paths; keep the Nextcloud site unchanged. HTTP should redirect to HTTPS, not proxy credentials. For HTTP/2, keep `http2_body_preread_size 512k;` in the Mochimono HTTPS server block, including on existing installations. This sets the initial per-stream upload window, not the maximum file size. Check `sudo nginx -t` before `sudo systemctl reload nginx`. Do not expose port `8642` directly. For a first deployment, restrict the new site to a VPN or trusted addresses.

The example disables request/response buffering for this site only. Large object uploads and downloads stream through Nginx. Friend Drive rendezvous is disabled by default; opt in with `MOCHIMONO_FRIEND_SIGNALING=1` only if you plan to expose that separate service on the same origin.

### Server resource profile

- Node uses its default heap sizing for the gateway and workers
- no service CPU quota or soft memory throttle; 8 GiB hard ceiling for the whole service
- the example runs one active library worker at a time
- no image/video processing on the VPS unless the optional thumbnail worker is enabled
- scheduled full-object scrubbing disabled by default
- automatic restart on failure
- persistent writes restricted to `/var/lib/mochimono`

Hosted catalogs use WAL and a 32 MiB SQLite page-cache target per active writer (48 MiB during pack projection). Pack storage enables `synchronous=FULL`. Object and thumbnail bytes stream from disk. The worker limit controls simultaneous active libraries, not the number of accounts. Higher concurrency needs more RAM and I/O capacity; long-running streams can keep a worker busy. Adjust MemoryMax to leave room for the OS and other services. Before opening the site to the Internet, validate login and session revocation, cross-account isolation, concurrent quota enforcement, backup and restore, and resource usage alongside Nextcloud on the target host.

## Pre-release data contract

Deploy the server and Agent together. The new SQLite formats are incompatible with earlier development data. Database type and schema version are checked separately. Hosted catalogs are bound to the account ID, and backup inventories are bound to their storage ID. Keep the backup metadata, inventory, catalog snapshot, and objects together.

For a fresh start with disposable test data, stop both processes, set aside the server data directory and the Agent profile (`~/.mochimono` by default), and use fresh backup destinations. Restore the admin bootstrap settings before starting an empty server. Re-import from the originals. Do not reset individual SQLite files or change their format stamps.

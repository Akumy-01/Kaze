# Authorized FLAC acquisition

Kaze now has a **获取 FLAC** sidebar view and a **查找授权 FLAC 音源** track context-menu action. Search by recording title, artist and optional ISRC, or browse the reviewed catalog. Choose an output folder, enqueue a track, and Kaze checks, downloads and imports it into the existing music library. Completed jobs expose playback, Explorer and the existing audio-quality analyzer.

## Shipped source and verified scope

The first adapter is deliberately limited to **Chris Zabriskie — The Black Hole**, Internet Archive item [`cz-blackhole`](https://archive.org/details/cz-blackhole). As checked on **2026-12-10**, its ten original FLAC files were publicly available and had source MD5 checksums and file sizes. Chris Zabriskie's own [music licensing statement](https://chriszabriskie.com/use/) says all his music is available under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). This independently corroborates the Archive item's matching license declaration; the implementation does not rely on arbitrary uploaders' license fields to authorize new catalogs.

The source verification downloaded **I Will Take You Home**, 12,760,336 bytes, with SHA-256 `45ade9e50031722dcc5831ee75729da2559d9614c78df77cec735ed2568d57b9`. A separate opt-in desktop test exercises the real Electron request path, library import and optional full FFmpeg decoding. Availability is a dated observation, not a promise of continued service. Each search and resolution rechecks the public item, creator, license, file visibility, original FLAC designation, size and MD5. A changed or missing permission record stops acquisition.

This does **not** provide a general commercial music catalog. Tidal, Qobuz and Deezer download adapters are not included: no authorized downloadable endpoint or account entitlement was supplied or verified. There are no private tokens, shared accounts, DRM handlers, decryption code, executable remote extensions, third-party stream resolvers or lossy-to-FLAC transcoding.

## Design and integration

- `src/shared/acquisition.ts`: typed queries, candidates, license evidence and queue snapshots across IPC.
- `src/main/acquisition/source.ts`: `AudioSource.search/resolve` contract and restricted HTTPS requests. Every redirect is checked against the reviewed Archive data hosts. HTTP 401, 403 and 429 stop acquisition without trying alternate media nodes or sources. No renderer-supplied URL or destination is accepted for download.
- `archive.ts`: curated catalog and live metadata resolution using the [official Internet Archive Metadata API](https://archive.org/developers/md-read.html). New catalog entries require independent artist/publisher permission evidence and an actual available original FLAC; a CC tag alone is insufficient.
- `matching.ts`: normalized title/artist/album matching, ISRC precedence and conflicting-ISRC rejection, duration tolerance and explicit version-marker checks. Different live, remix, edit and instrumental versions do not silently substitute. Cross-source fallback requires the same ISRC or exact metadata plus a known matching duration. The shipping adapter also tries Archive's own alternate nodes.
- `download.ts`: bounded streaming (1 GiB per track), a 20-second inactivity timeout with alternate-node retry, a staging directory on the target filesystem, exact size/MD5 verification, SHA-256 receipt, FLAC STREAMINFO/metadata/frame-sync checks and duration validation. Publishing the completed track directory is atomic. Original tags, embedded artwork and audio bytes remain unchanged. Existing identical downloads are revalidated and reused; different local files are never overwritten. Missing provenance receipts are recreated only after byte verification; conflicting receipts are preserved and reported.
- `service.ts`: a serial queue with 20 active-job slots, bounded candidate/history snapshots, progress, cancellation, deadlines and conservative source fallback. Normal application exit waits for cancellation cleanup; a force kill or power failure can leave a hidden `.kaze-download-*` staging directory. Such directories are ignored by Kaze's library scanner and can be removed after checking no download is active. The queue is in memory; incomplete jobs are restarted from the beginning after reopening.
- `ipc.ts`: restricts controls to the main window, persists the chosen output directory under userData, and imports through Kaze's existing `addPaths`, tag parser, cover cache and `library:updated` event. Node's standards-compliant `fetch` is used because Electron's `net.fetch` rejects manual redirects; no browser-session cookies are needed for this public source. Networking uses the Node runtime's configuration rather than Chromium's session proxy configuration.
- Renderer: matches the existing glass surfaces and theme variables; shows licensing evidence, search state, progress, errors, retries and library actions. The context-menu path prefills an existing track's metadata without replacing that file or its playlists.

Each track directory contains `source.json`: title, artist, album, source URL and identifier, license URL, independent permission evidence URL, attribution, timestamp, source MD5, SHA-256 and an unchanged-bytes declaration. Retain this record when sharing under CC BY 4.0. These checks establish transport integrity and a FLAC container; they do not prove lossless mastering or replace the existing spectral analyzer. The application does not bundle a full-stream decoder for acquisition validation. Optional test-time FFmpeg decoding provides an additional check of the actual sampled source.

## Relationship to SpotiFLAC / Mornye

[SpotiFLAC's extension documentation](https://spotiflac.com/extension) separates search, download and metadata providers and describes fallback routing. The reviewed [Mornye Jellyfin manifest](https://github.com/mornyeapp/Mornye-Extension/blob/main/sources/jellyfin/manifest.json) and [implementation](https://github.com/mornyeapp/Mornye-Extension/blob/main/sources/jellyfin/index.js) distinguish original files from transcoded alternatives and separate lookup from download resolution. Those architectural ideas inform this workflow. Mornye-Extension publishes an [LGPL v3 license](https://github.com/mornyeapp/Mornye-Extension/blob/main/LICENSE); this implementation is independently written and copies none of its code or assets, installs no extension packages, and adds no dependency on that project. A software license also does not grant rights to its providers' media.

## Verification

Use Node 22.18+ (Node 24 in CI), npm and Windows for the desktop test:

```sh
npm ci
npm run typecheck
npm test
npm run test:e2e
```

`npm test` runs offline matching, authorization, restricted-redirect, corruption, provenance, reuse, cancellation, queue, shutdown, timeout, fallback and import-recovery cases. The default Playwright desktop test uses generated tagged silence and an isolated userData/music directory. It exercises the real preload, IPC, downloader, parser and UI; only external responses are mocked. Test windows remain hidden and audio is muted. The live test is skipped by default so CI does not depend on an external catalog.

The opt-in CLI source check actually downloads and validates one reviewed file, prints the dated result and removes its temporary audio:

```sh
npm run test:source
```

For the real desktop/network check, after building, in PowerShell:

```powershell
$env:KAZE_LIVE_AUDIO = '1'
# Optional: requires ffmpeg on PATH; verifies full decoding of the downloaded recording.
$env:KAZE_VERIFY_FFMPEG = '1'
npx playwright test -g 'live reviewed'
```

Live test results include source/license/checksum evidence and screenshots under `test-results/`; audio is removed on test completion. The Windows GitHub Actions workflow runs offline tests, type checking, a production build and the deterministic desktop test. New adapters need their own reviewed host policy, authorization checks and tests before registration; arbitrary provider manifests are not loaded at runtime.

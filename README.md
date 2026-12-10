# FrameFlow

Extract high-quality **PNG** frames from a video entirely in the browser. Nothing is uploaded to a server.

## Features

- Extraction modes: **interval** (default 1s), **target FPS**, or **every frame**
- Full-resolution PNG capture (native video dimensions, no downscaling on export)
- Select frames while extraction runs; download single PNGs or a ZIP
- Videos over **200 MB** are processed in **time segments** to limit peak memory
- `beforeunload` warning while extraction is active
- **New video & free memory** clears object URLs, IndexedDB session data, and resets the UI

## GitHub Pages

1. Push this repository to GitHub.
2. Open **Settings → Pages**.
3. Set **Source** to **Deploy from a branch**, branch **`main`** (or `master`), folder **`/ (root)`**.
4. Save. Your site will be at `https://<user>.github.io/<repo>/`.

No build step required — static `index.html`, `styles.css`, and `app.js`.

## Privacy

All processing uses the File API, `<video>`, `<canvas>`, and IndexedDB in your browser session only.
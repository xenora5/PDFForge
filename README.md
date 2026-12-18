# PDFForge

A fast, dark-themed, unlimited personal PDF toolkit with zero ads, zero watermarks, zero tracking, and zero file-size caps.

**Live GitHub Pages (`Merge` offline mode):** https://xenora5.github.io/PDFForge/

## Features

1. **Merge (`Merge` tab)** — 100% client-side in a Web Worker using `pdf-lib`. Drag-and-drop PDFs, reorder via drag or keyboard, handle 1,000+ page documents without freezing the UI, and work offline after first load.
2. **Convert to PDF (`Convert to PDF` tab)** — Local Docker service powered by headless LibreOffice (`doc`, `docx`, `ppt`, `pptx` → PDF).
3. **PDF to PPT & Images (`PDF to PPT & Images` tab)** — Export PDFs to PNG/JPG (72 / 150 / 300 DPI, ZIP download) 100% client-side with `PDF.js`, or convert PDFs to `.pptx` via Docker (Visual Exact Slides with `pdftoppm` + `python-pptx`, or Editable Slides via LibreOffice).
4. **Compress (`Compress` tab)** — Local Docker service powered by Ghostscript. Preserves selectable vector text while downsampling embedded images (`Light` 150 dpi, `Balanced` 120 dpi, `Maximum` 72 dpi, or custom DPI + JPEG quality).

Tools can be chained in one flow: **Convert to PDF → Merge → Compress**.

---

## Run Locally

### Option A: Static Mode (`Merge` only, works offline)

Serve the directory with any static HTTP server (Service Workers require `http://localhost` / `http://127.0.0.1` or `https://`):

```bash
# With Python 3
python -m http.server 8080

# Or with Node
npx serve -l 8080 .
```

Then open `http://localhost:8080`.

### Option B: Full Local Mode (`Merge` + `Convert to PDF` + `Compress`)

Requires Docker Desktop:

```bash
docker compose up --build
```

Then open **`http://127.0.0.1:8787`**. The container serves both the web app and the localhost-only converter API so there are no CORS or mixed-content issues, and temp files are deleted immediately after each job.

---

## Deploy Static Frontend to GitHub Pages

1. Push the repository to GitHub (the root contains `index.html`, `sw.js`, `styles/`, `src/`, `vendor/`, and `assets/`).
2. In your GitHub repo, go to **Settings → Pages**.
3. Set **Source** to **Deploy from a branch**, pick `main` and `/ (root)`, then save.
4. Open your published `https://<username>.github.io/<repo>/` URL. `Merge` works fully offline after the first load; `Convert to PDF` and `Compress` remain available whenever you run `docker compose up` locally.

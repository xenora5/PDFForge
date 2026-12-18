import asyncio
import os
import re
import shutil
import tempfile
import time
import uuid
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from PIL import Image
from pptx import Presentation
from pptx.util import Inches
from pypdf import PdfReader
from starlette.background import BackgroundTask

APP_ROOT = Path(__file__).resolve().parent.parent
CONVERT_EXTENSIONS = {".doc", ".docx", ".ppt", ".pptx"}

PRESETS = {
    "light": {"dpi": 150, "jpeg_quality": 85},
    "balanced": {"dpi": 120, "jpeg_quality": 75},
    "maximum": {"dpi": 72, "jpeg_quality": 55},
}

PAGE_RE = re.compile(r"Page\s+(\d+)", re.IGNORECASE)


@dataclass
class JobState:
    job_id: str
    kind: str  # "convert" | "compress"
    work_dir: Path
    input_path: Path
    original_name: str
    original_size: int
    output_path: Optional[Path] = None
    output_name: str = ""
    status: str = "queued"  # queued | running | done | error | cancelled
    percent: float = 0.0
    label: str = "Queued…"
    error: Optional[str] = None
    kept_original: bool = False
    compressed_size: Optional[int] = None
    final_size: Optional[int] = None
    total_pages: Optional[int] = None
    process: Optional[asyncio.subprocess.Process] = None
    cancelled: bool = False
    created_at: float = field(default_factory=time.time)


jobs: dict[str, JobState] = {}


def cleanup_job_dir(job_id: str, remove_record: bool = False) -> None:
    job = jobs.get(job_id)
    if not job:
        return
    if job.work_dir.exists():
        shutil.rmtree(job.work_dir, ignore_errors=True)
    if remove_record:
        jobs.pop(job_id, None)


async def sweep_stale_jobs() -> None:
    while True:
        await asyncio.sleep(120)
        cutoff = time.time() - 900  # 15 minutes fallback if client tab vanished
        stale_ids = [
            jid
            for jid, j in list(jobs.items())
            if j.status in ("done", "error", "cancelled") and j.created_at < cutoff
        ]
        for jid in stale_ids:
            cleanup_job_dir(jid, remove_record=True)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    task = asyncio.create_task(sweep_stale_jobs())
    try:
        yield
    finally:
        task.cancel()
        for jid in list(jobs.keys()):
            job = jobs[jid]
            if job.process and job.process.returncode is None:
                job.process.kill()
            cleanup_job_dir(jid, remove_record=True)


app = FastAPI(title="PDFForge Local Converter", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=r"^https?://(localhost|127\.0\.0\.1)(:\d+)?$",
    allow_methods=["*"],
    allow_headers=["*"],
)


def _safe_filename(name: str, fallback: str) -> str:
    base = Path(name or fallback).name
    cleaned = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", base).strip()
    return cleaned or fallback


def _output_name_with_ext(original_name: str, ext: str, suffix: str = "") -> str:
    stem = Path(original_name).stem or "document"
    return f"{stem}{suffix}{ext}"


def _pdf_output_name(original_name: str, suffix: str = "") -> str:
    return _output_name_with_ext(original_name, ".pdf", suffix)


async def _stream_upload_to_disk(upload: UploadFile, dest_path: Path) -> int:
    total = 0
    try:
        with dest_path.open("wb") as out_f:
            while True:
                chunk = await upload.read(1024 * 1024)
                if not chunk:
                    break
                out_f.write(chunk)
                total += len(chunk)
    finally:
        await upload.close()
    return total


def _inspect_pdf(pdf_path: Path) -> int:
    with pdf_path.open("rb") as f:
        header = f.read(1024)
    if b"%PDF-" not in header:
        raise ValueError("File is missing the %PDF- header and may be corrupted.")
    try:
        reader = PdfReader(str(pdf_path))
        if reader.is_encrypted:
            raise ValueError("File is password-protected (encrypted) and cannot be compressed without unlocking it first.")
        pages = len(reader.pages)
        if pages <= 0:
            raise ValueError("PDF contains 0 pages.")
        return pages
    except ValueError:
        raise
    except Exception as exc:
        raise ValueError(f"PDF appears corrupted or unreadable ({exc}).") from exc


async def _terminate_process(proc: Optional[asyncio.subprocess.Process]) -> None:
    if not proc or proc.returncode is not None:
        return
    try:
        proc.terminate()
        await asyncio.wait_for(proc.wait(), timeout=2.0)
    except asyncio.TimeoutError:
        proc.kill()
        await proc.wait()
    except ProcessLookupError:
        pass


async def _run_convert_job(job: JobState) -> None:
    lo_profile = job.work_dir / "lo_profile"
    lo_profile.mkdir(exist_ok=True)
    out_dir = job.work_dir / "out"
    out_dir.mkdir(exist_ok=True)

    job.status = "running"
    job.percent = 15.0
    job.label = f'Converting "{job.original_name}" with LibreOffice…'

    cmd = [
        "soffice",
        "--headless",
        "--nologo",
        "--nofirststartwizard",
        "--norestore",
        f"-env:UserInstallation={lo_profile.as_uri()}",
        "--convert-to",
        "pdf",
        "--outdir",
        str(out_dir),
        str(job.input_path),
    ]

    log_path = job.work_dir / "libreoffice.log"
    try:
        env = os.environ.copy()
        env["HOME"] = str(job.work_dir)
        with log_path.open("wb") as log_f:
            proc = await asyncio.create_subprocess_exec(
                *cmd,
                stdout=log_f,
                stderr=asyncio.subprocess.STDOUT,
                env=env,
            )
            job.process = proc

            # LibreOffice headless does not emit page-by-page progress; advance smoothly up to 88%
            while proc.returncode is None:
                if job.cancelled:
                    await _terminate_process(proc)
                    job.status = "cancelled"
                    job.label = "Cancelled"
                    cleanup_job_dir(job.job_id)
                    return
                try:
                    await asyncio.wait_for(proc.wait(), timeout=0.4)
                except asyncio.TimeoutError:
                    if job.percent < 88.0:
                        job.percent = min(88.0, job.percent + 2.5)

        if job.cancelled:
            job.status = "cancelled"
            job.label = "Cancelled"
            cleanup_job_dir(job.job_id)
            return

        if proc.returncode != 0:
            err_msg = log_path.read_text(encoding="utf-8", errors="replace").strip() if log_path.exists() else ""
            raise RuntimeError(err_msg or f"LibreOffice exited with code {proc.returncode}")

        pdfs = list(out_dir.glob("*.pdf"))
        if not pdfs:
            raise RuntimeError("LibreOffice finished without producing a PDF file.")

        job.output_path = pdfs[0]
        job.output_name = _pdf_output_name(job.original_name)
        job.final_size = job.output_path.stat().st_size
        job.percent = 100.0
        job.label = "Conversion complete"
        job.status = "done"
        # Remove input file right away; output file is deleted once downloaded
        job.input_path.unlink(missing_ok=True)
    except Exception as exc:
        if job.cancelled:
            job.status = "cancelled"
            job.label = "Cancelled"
        else:
            job.status = "error"
            job.error = f'Failed to convert "{job.original_name}": {exc}'
        cleanup_job_dir(job.job_id)


async def _run_compress_job(job: JobState, dpi: int, jpeg_quality: int) -> None:
    out_path = job.work_dir / "compressed.pdf"
    job.status = "running"
    job.percent = 5.0
    job.label = f'Inspecting "{job.original_name}"…'

    try:
        total_pages = await asyncio.to_thread(_inspect_pdf, job.input_path)
        job.total_pages = total_pages
    except ValueError as exc:
        job.status = "error"
        job.error = f'"{job.original_name}": {exc}'
        cleanup_job_dir(job.job_id)
        return

    if job.cancelled:
        job.status = "cancelled"
        cleanup_job_dir(job.job_id)
        return

    mono_dpi = max(dpi, 150) if dpi >= 120 else dpi
    cmd = [
        "gs",
        "-sDEVICE=pdfwrite",
        "-dCompatibilityLevel=1.4",
        "-dNOPAUSE",
        "-dBATCH",
        "-dSAFER",
        "-dDetectDuplicateImages=true",
        "-dCompressFonts=true",
        "-dSubsetFonts=true",
        "-dPassThroughJPEGImages=false",
        "-dDownsampleColorImages=true",
        "-dColorImageDownsampleType=/Bicubic",
        f"-dColorImageResolution={dpi}",
        "-dColorImageDownsampleThreshold=1.0",
        "-dAutoFilterColorImages=false",
        "-dColorImageFilter=/DCTEncode",
        "-dDownsampleGrayImages=true",
        "-dGrayImageDownsampleType=/Bicubic",
        f"-dGrayImageResolution={dpi}",
        "-dGrayImageDownsampleThreshold=1.0",
        "-dAutoFilterGrayImages=false",
        "-dGrayImageFilter=/DCTEncode",
        "-dDownsampleMonoImages=true",
        "-dMonoImageDownsampleType=/Subsample",
        f"-dMonoImageResolution={mono_dpi}",
        f"-dJPEGQ={jpeg_quality}",
        f"-sOutputFile={out_path}",
        str(job.input_path),
    ]

    job.label = f'Compressing "{job.original_name}" (0 / {total_pages} pages)…'

    try:
        proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
        )
        job.process = proc

        current_page = 0
        assert proc.stdout is not None
        while True:
            if job.cancelled:
                await _terminate_process(proc)
                job.status = "cancelled"
                job.label = "Cancelled"
                cleanup_job_dir(job.job_id)
                return

            try:
                line_bytes = await asyncio.wait_for(proc.stdout.readline(), timeout=0.35)
            except asyncio.TimeoutError:
                continue

            if not line_bytes:
                break

            line = line_bytes.decode("utf-8", errors="replace").strip()
            match = PAGE_RE.search(line)
            if match:
                current_page = min(int(match.group(1)), total_pages)
                pct = 5.0 + (current_page / max(total_pages, 1)) * 90.0
                job.percent = min(96.0, pct)
                job.label = f'Compressing "{job.original_name}" · Page {current_page} / {total_pages}'

        rc = await proc.wait()
        if job.cancelled:
            job.status = "cancelled"
            job.label = "Cancelled"
            cleanup_job_dir(job.job_id)
            return

        if rc != 0 or not out_path.exists():
            raise RuntimeError(f"Ghostscript exited with code {rc}.")

        compressed_size = out_path.stat().st_size
        job.compressed_size = compressed_size
        job.output_name = _pdf_output_name(job.original_name, "_compressed")

        if compressed_size >= job.original_size:
            # Keep original when Ghostscript output is not smaller
            out_path.unlink(missing_ok=True)
            job.output_path = job.input_path
            job.kept_original = True
            job.final_size = job.original_size
            job.output_name = _pdf_output_name(job.original_name)
        else:
            job.input_path.unlink(missing_ok=True)
            job.output_path = out_path
            job.kept_original = False
            job.final_size = compressed_size

        job.percent = 100.0
        job.label = "Compression complete"
        job.status = "done"
    except Exception as exc:
        if job.cancelled:
            job.status = "cancelled"
            job.label = "Cancelled"
        else:
            job.status = "error"
            job.error = f'Failed to compress "{job.original_name}": {exc}'
        cleanup_job_dir(job.job_id)


async def _run_pdf_to_pptx_job(job: JobState, mode: str) -> None:
    job.status = "running"
    job.percent = 5.0
    job.label = f'Inspecting "{job.original_name}"…'

    try:
        total_pages = await asyncio.to_thread(_inspect_pdf, job.input_path)
        job.total_pages = total_pages
    except ValueError as exc:
        job.status = "error"
        job.error = f'"{job.original_name}": {exc}'
        cleanup_job_dir(job.job_id)
        return

    if job.cancelled:
        job.status = "cancelled"
        cleanup_job_dir(job.job_id)
        return

    out_dir = job.work_dir / "out"
    out_dir.mkdir(exist_ok=True)

    try:
        if mode == "editable":
            lo_profile = job.work_dir / "lo_profile"
            lo_profile.mkdir(exist_ok=True)
            log_path = job.work_dir / "libreoffice.log"
            job.percent = 18.0
            job.label = f'Converting "{job.original_name}" to editable PPTX (LibreOffice)…'

            cmd = [
                "soffice",
                "--headless",
                "--nologo",
                "--nofirststartwizard",
                "--norestore",
                f"-env:UserInstallation={lo_profile.as_uri()}",
                "--infilter=impress_pdf_import",
                "--convert-to",
                "pptx",
                "--outdir",
                str(out_dir),
                str(job.input_path),
            ]
            env = os.environ.copy()
            env["HOME"] = str(job.work_dir)
            with log_path.open("wb") as log_f:
                proc = await asyncio.create_subprocess_exec(
                    *cmd,
                    stdout=log_f,
                    stderr=asyncio.subprocess.STDOUT,
                    env=env,
                )
                job.process = proc
                while proc.returncode is None:
                    if job.cancelled:
                        await _terminate_process(proc)
                        job.status = "cancelled"
                        job.label = "Cancelled"
                        cleanup_job_dir(job.job_id)
                        return
                    try:
                        await asyncio.wait_for(proc.wait(), timeout=0.4)
                    except asyncio.TimeoutError:
                        if job.percent < 88.0:
                            job.percent = min(88.0, job.percent + 2.5)

            if proc.returncode != 0:
                err_msg = log_path.read_text(encoding="utf-8", errors="replace").strip() if log_path.exists() else ""
                raise RuntimeError(err_msg or f"LibreOffice exited with code {proc.returncode}")

            pptx_files = list(out_dir.glob("*.pptx"))
            if not pptx_files:
                raise RuntimeError("LibreOffice finished without producing a PPTX file.")
            job.output_path = pptx_files[0]
        else:
            pages_dir = job.work_dir / "pages"
            pages_dir.mkdir(exist_ok=True)
            prefix = pages_dir / "slide"
            job.percent = 10.0
            job.label = f'Rendering {total_pages} page(s) to slides…'

            cmd = ["pdftoppm", "-png", "-r", "150", str(job.input_path), str(prefix)]
            log_path = job.work_dir / "pdftoppm.log"
            with log_path.open("wb") as log_f:
                proc = await asyncio.create_subprocess_exec(
                    *cmd,
                    stdout=log_f,
                    stderr=asyncio.subprocess.STDOUT,
                )
                job.process = proc
                while proc.returncode is None:
                    if job.cancelled:
                        await _terminate_process(proc)
                        job.status = "cancelled"
                        job.label = "Cancelled"
                        cleanup_job_dir(job.job_id)
                        return
                    try:
                        await asyncio.wait_for(proc.wait(), timeout=0.3)
                    except asyncio.TimeoutError:
                        rendered = len(list(pages_dir.glob("slide-*.png")))
                        job.percent = min(78.0, 10.0 + (rendered / max(total_pages, 1)) * 68.0)
                        job.label = f'Rendering "{job.original_name}" · Page {min(rendered, total_pages)} / {total_pages}'

            if proc.returncode != 0:
                err_msg = log_path.read_text(encoding="utf-8", errors="replace").strip() if log_path.exists() else ""
                raise RuntimeError(err_msg or f"pdftoppm exited with code {proc.returncode}")

            image_paths = sorted(pages_dir.glob("slide-*.png"))
            if not image_paths:
                raise RuntimeError("No slide images were rendered from PDF.")

            job.percent = 84.0
            job.label = f'Building PPTX deck ({len(image_paths)} slides)…'
            out_pptx = out_dir / "slides.pptx"

            def _build_deck() -> None:
                prs = Presentation()
                blank_layout = prs.slide_layouts[6]
                with Image.open(image_paths[0]) as first_img:
                    w0, h0 = first_img.size
                # Fit slide width to 13.333 in (or 10 in for portrait) preserving aspect ratio
                slide_w_in = 13.333 if w0 >= h0 else 7.5
                slide_h_in = slide_w_in * (h0 / max(w0, 1))
                prs.slide_width = Inches(slide_w_in)
                prs.slide_height = Inches(slide_h_in)

                for img_path in image_paths:
                    slide = prs.slides.add_slide(blank_layout)
                    with Image.open(img_path) as im:
                        iw, ih = im.size
                    scale = min(slide_w_in / max(iw, 1), slide_h_in / max(ih, 1))
                    draw_w = iw * scale
                    draw_h = ih * scale
                    left = (slide_w_in - draw_w) / 2
                    top = (slide_h_in - draw_h) / 2
                    slide.shapes.add_picture(str(img_path), Inches(left), Inches(top), width=Inches(draw_w), height=Inches(draw_h))

                prs.save(str(out_pptx))

            await asyncio.to_thread(_build_deck)
            job.output_path = out_pptx

        job.output_name = _output_name_with_ext(job.original_name, ".pptx")
        job.final_size = job.output_path.stat().st_size
        job.percent = 100.0
        job.label = "Conversion complete"
        job.status = "done"
        job.input_path.unlink(missing_ok=True)
    except Exception as exc:
        if job.cancelled:
            job.status = "cancelled"
            job.label = "Cancelled"
        else:
            job.status = "error"
            job.error = f'Failed to convert "{job.original_name}" to PPTX: {exc}'
        cleanup_job_dir(job.job_id)


@app.get("/api/health")
async def health():
    return JSONResponse(
        {
            "ok": True,
            "libreoffice": shutil.which("soffice") is not None,
            "ghostscript": shutil.which("gs") is not None,
            "pdftoppm": shutil.which("pdftoppm") is not None,
        }
    )


@app.post("/api/convert")
async def start_convert(file: UploadFile = File(...)):
    safe_name = _safe_filename(file.filename or "document.docx", "document.docx")
    ext = Path(safe_name).suffix.lower()
    if ext not in CONVERT_EXTENSIONS:
        await file.close()
        raise HTTPException(
            status_code=400,
            detail=f'Unsupported file "{safe_name}". Allowed formats: .doc, .docx, .ppt, .pptx',
        )

    job_id = uuid.uuid4().hex
    work_dir = Path(tempfile.mkdtemp(prefix=f"pdfforge_{job_id}_"))
    input_path = work_dir / f"input{ext}"
    size = await _stream_upload_to_disk(file, input_path)

    if size == 0:
        shutil.rmtree(work_dir, ignore_errors=True)
        raise HTTPException(status_code=400, detail=f'"{safe_name}" is empty (0 bytes).')

    job = JobState(
        job_id=job_id,
        kind="convert",
        work_dir=work_dir,
        input_path=input_path,
        original_name=safe_name,
        original_size=size,
    )
    jobs[job_id] = job
    asyncio.create_task(_run_convert_job(job))
    return {"jobId": job_id}


@app.post("/api/compress")
async def start_compress(
    file: UploadFile = File(...),
    preset: str = Form("balanced"),
    dpi: Optional[int] = Form(None),
    jpeg_quality: Optional[int] = Form(None),
):
    safe_name = _safe_filename(file.filename or "document.pdf", "document.pdf")
    if Path(safe_name).suffix.lower() != ".pdf":
        await file.close()
        raise HTTPException(status_code=400, detail=f'"{safe_name}" is not a .pdf file.')

    if preset == "custom":
        target_dpi = max(36, min(600, int(dpi or 120)))
        target_q = max(10, min(100, int(jpeg_quality or 75)))
    elif preset in PRESETS:
        target_dpi = PRESETS[preset]["dpi"]
        target_q = PRESETS[preset]["jpeg_quality"]
    else:
        await file.close()
        raise HTTPException(status_code=400, detail=f'Unknown compression preset "{preset}".')

    job_id = uuid.uuid4().hex
    work_dir = Path(tempfile.mkdtemp(prefix=f"pdfforge_{job_id}_"))
    input_path = work_dir / "input.pdf"
    size = await _stream_upload_to_disk(file, input_path)

    if size < 8:
        shutil.rmtree(work_dir, ignore_errors=True)
        raise HTTPException(status_code=400, detail=f'"{safe_name}" is empty or too small to be a valid PDF.')

    job = JobState(
        job_id=job_id,
        kind="compress",
        work_dir=work_dir,
        input_path=input_path,
        original_name=safe_name,
        original_size=size,
    )
    jobs[job_id] = job
    asyncio.create_task(_run_compress_job(job, target_dpi, target_q))
    return {"jobId": job_id}


@app.post("/api/pdf-to-pptx")
async def start_pdf_to_pptx(
    file: UploadFile = File(...),
    mode: str = Form("visual"),
):
    safe_name = _safe_filename(file.filename or "document.pdf", "document.pdf")
    if Path(safe_name).suffix.lower() != ".pdf":
        await file.close()
        raise HTTPException(status_code=400, detail=f'"{safe_name}" is not a .pdf file.')
    if mode not in ("visual", "editable"):
        await file.close()
        raise HTTPException(status_code=400, detail=f'Unknown PPTX mode "{mode}".')

    job_id = uuid.uuid4().hex
    work_dir = Path(tempfile.mkdtemp(prefix=f"pdfforge_{job_id}_"))
    input_path = work_dir / "input.pdf"
    size = await _stream_upload_to_disk(file, input_path)

    if size < 8:
        shutil.rmtree(work_dir, ignore_errors=True)
        raise HTTPException(status_code=400, detail=f'"{safe_name}" is empty or too small to be a valid PDF.')

    job = JobState(
        job_id=job_id,
        kind="pdf-to-pptx",
        work_dir=work_dir,
        input_path=input_path,
        original_name=safe_name,
        original_size=size,
    )
    jobs[job_id] = job
    asyncio.create_task(_run_pdf_to_pptx_job(job, mode))
    return {"jobId": job_id}


@app.get("/api/jobs/{job_id}")
async def get_job_status(job_id: str):
    job = jobs.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Job not found or already cleaned up.")
    return {
        "jobId": job.job_id,
        "kind": job.kind,
        "status": job.status,
        "percent": round(job.percent, 1),
        "label": job.label,
        "error": job.error,
        "originalName": job.original_name,
        "originalSize": job.original_size,
        "compressedSize": job.compressed_size,
        "finalSize": job.final_size,
        "keptOriginal": job.kept_original,
        "outputName": job.output_name,
        "totalPages": job.total_pages,
    }


@app.post("/api/jobs/{job_id}/cancel")
async def cancel_job(job_id: str):
    job = jobs.get(job_id)
    if not job:
        return {"ok": True}
    job.cancelled = True
    if job.process and job.process.returncode is None:
        await _terminate_process(job.process)
    if job.status == "done":
        cleanup_job_dir(job_id, remove_record=True)
    return {"ok": True}


@app.get("/api/jobs/{job_id}/result")
async def download_job_result(job_id: str):
    job = jobs.get(job_id)
    if not job or job.status != "done" or not job.output_path or not job.output_path.exists():
        raise HTTPException(status_code=404, detail="Result not available.")

    media_type = (
        "application/vnd.openxmlformats-officedocument.presentationml.presentation"
        if job.output_path.suffix.lower() == ".pptx"
        else "application/pdf"
    )

    # Delete temp directory and job record immediately after streaming response completes
    return FileResponse(
        path=job.output_path,
        media_type=media_type,
        filename=job.output_name or f"output{job.output_path.suffix}",
        background=BackgroundTask(cleanup_job_dir, job_id, True),
    )


# Serve static PDFForge web app on the same origin (must be mounted after /api routes)
app.mount("/", StaticFiles(directory=str(APP_ROOT), html=True), name="static")

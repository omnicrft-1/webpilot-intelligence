import asyncio, os, socket, ipaddress, uuid, time
from urllib.parse import urlparse
from fastapi import FastAPI, Header, HTTPException
from pydantic import BaseModel, HttpUrl, Field
from playwright.async_api import async_playwright

app = FastAPI(title="WebPilot Browser Worker", version="0.1.0")
API_KEY = os.getenv("WORKER_API_KEY", "")
MAX_WORKERS = max(1, min(8, int(os.getenv("MAX_WORKERS", "2"))))
SEM = asyncio.Semaphore(MAX_WORKERS)
JOBS = {}

class ScanRequest(BaseModel):
    url: HttpUrl
    max_pages: int = Field(default=5, ge=1, le=20)
    device: str = "desktop"
    auto_scroll: bool = True
    screenshots: bool = False

def authorize(value):
    if not API_KEY or value != f"Bearer {API_KEY}":
        raise HTTPException(401, "Worker authentication required")

async def safe_url(value):
    p = urlparse(str(value))
    if p.scheme not in ("http", "https") or not p.hostname:
        raise ValueError("Only public HTTP(S) URLs are accepted")
    if p.username or p.password:
        raise ValueError("URL credentials are blocked")
    host = p.hostname.lower()
    if host in ("localhost",) or host.endswith((".localhost", ".local", ".internal")):
        raise ValueError("Local and internal hosts are blocked")
    loop = asyncio.get_running_loop()
    infos = await loop.getaddrinfo(host, p.port or (443 if p.scheme == "https" else 80), type=socket.SOCK_STREAM)
    addresses = {item[4][0] for item in infos}
    if not addresses:
        raise ValueError("Host did not resolve")
    for addr in addresses:
        ip = ipaddress.ip_address(addr)
        if not ip.is_global:
            raise ValueError("Private, loopback and reserved IP ranges are blocked")
    return str(value)

@app.get("/health")
async def health():
    return {"ok": True, "service": "webpilot-browser-worker", "max_workers": MAX_WORKERS}

@app.get("/jobs")
async def jobs(authorization: str = Header(default="")):
    authorize(authorization)
    return list(JOBS.values())[-100:]

@app.get("/jobs/{job_id}")
async def job_status(job_id: str, authorization: str = Header(default="")):
    authorize(authorization)
    if job_id not in JOBS: raise HTTPException(404, "Job not found")
    return JOBS[job_id]

async def run_scan(job_id, req):
    async with SEM:
        job = JOBS[job_id]
        job.update(status="running", started_at=time.time())
        try:
            target = await safe_url(req.url)
            visited, queue, records = set(), [target], []
            async with async_playwright() as p:
                browser = await p.chromium.launch(headless=True)
                context = await browser.new_context(
                    viewport={"width":390,"height":844} if req.device == "mobile" else {"width":1440,"height":900}
                )
                while queue and len(records) < req.max_pages:
                    current = queue.pop(0)
                    if current in visited: continue
                    visited.add(current)
                    page = await context.new_page()
                    events = []
                    page.on("console", lambda msg: events.append({"type":"console","message":msg.text[:180]}) if msg.type == "error" else None)
                    page.on("requestfailed", lambda r: events.append({"type":"requestfailed","url":r.url[:180]}))
                    try:
                        response = await page.goto(current, wait_until="domcontentloaded", timeout=45000)
                        if req.auto_scroll:
                            await page.evaluate("""async()=>{let h=document.documentElement.scrollHeight;for(let y=0;y<h;y+=Math.max(350,Math.floor(innerHeight*.7))){scrollTo(0,y);await new Promise(r=>setTimeout(r,120));h=document.documentElement.scrollHeight}scrollTo(0,0)}""")
                        data = await page.evaluate("""()=>({title:document.title,url:location.href,height:document.documentElement.scrollHeight,links:[...document.querySelectorAll('a[href]')].map(a=>a.href).filter(x=>x.startsWith('http')).slice(0,200),headings:[...document.querySelectorAll('h1,h2,h3')].map(x=>x.innerText.trim()).filter(Boolean).slice(0,60),controls:[...document.querySelectorAll('button,input,select,textarea')].length,images:document.images.length})""")
                        shot = None
                        if req.screenshots:
                            shot = (await page.screenshot(type="jpeg", quality=50)).hex()
                        records.append({"url":current,"http_status":response.status if response else None,"page":data,"events":events[:30],"screenshot_jpeg_hex":shot})
                        origin = urlparse(target).netloc
                        for link in data["links"]:
                            parsed = urlparse(link)
                            if parsed.netloc == origin and link not in visited and link not in queue:
                                queue.append(link)
                    except Exception as exc:
                        records.append({"url":current,"error":str(exc)[:250]})
                    finally:
                        await page.close()
                    job.update(progress=min(99, int(len(records)/req.max_pages*100)), pages=len(records), activity=f"Inspected {current}")
                await context.close()
                await browser.close()
            job.update(status="completed", progress=100, pages=len(records), results=records, completed_at=time.time())
        except Exception as exc:
            job.update(status="failed", error=str(exc)[:300], completed_at=time.time())

@app.post("/scan", status_code=202)
async def scan(req: ScanRequest, authorization: str = Header(default="")):
    authorize(authorization)
    await safe_url(req.url)
    job_id = str(uuid.uuid4())
    agent_id = "agent-" + uuid.uuid4().hex[:12]
    JOBS[job_id] = {"id":job_id,"agent_id":agent_id,"isolation":"dedicated-browser-context","status":"queued","progress":0,"pages":0,"activity":"Queued"}
    asyncio.create_task(run_scan(job_id, req))
    return {"id":job_id,"agent_id":agent_id,"isolation":"dedicated-browser-context","status":"queued"}


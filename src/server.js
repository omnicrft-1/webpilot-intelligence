import express from "express";
import { chromium } from "playwright";
import dns from "node:dns/promises";
import ipaddr from "ipaddr.js";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const app = express();
const PORT = Number(process.env.PORT || 3000);
const MAX_PAGES = Math.min(100, Math.max(1, Number(process.env.MAX_PAGES || 100)));
const TIMEOUT = Math.min(90000, Math.max(10000, Number(process.env.SCAN_TIMEOUT_MS || 45000)));
const jobs = new Map();
const root = path.dirname(fileURLToPath(import.meta.url));
app.use(express.json({ limit: "256kb" }));
app.use(express.static(path.join(root, "../public")));

function publicIp(address) {
  try { return ipaddr.parse(address).range() === "unicast"; } catch { return false; }
}
async function validateUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new Error("Enter a valid URL."); }
  if (!["http:", "https:"].includes(u.protocol)) throw new Error("Only HTTP and HTTPS URLs are supported.");
  if (u.username || u.password) throw new Error("URLs containing credentials are not allowed.");
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) throw new Error("Local and internal hosts are blocked.");
  const records = await dns.lookup(host, { all: true, verbatim: true }).catch(() => []);
  if (!records.length || records.some(r => !publicIp(r.address))) throw new Error("The URL must resolve only to public IP addresses.");
  return u.toString();
}
async function inspect(page) {
  return page.evaluate(() => {
    const label = el => (el.innerText || el.getAttribute("aria-label") || el.getAttribute("title") || "").trim().slice(0, 200);
    const links = [...document.querySelectorAll("a[href]")].map(a => ({ text: label(a), href: a.href })).filter(x => /^https?:/.test(x.href)).slice(0, 250);
    const headings = [...document.querySelectorAll("h1,h2,h3")].map(h => ({ level: h.tagName, text: label(h) })).slice(0, 80);
    const controls = [...document.querySelectorAll("button,input,select,textarea,[role=button]")].map(e => ({ tag: e.tagName, label: label(e) || e.getAttribute("placeholder") || "", type: e.getAttribute("type") || "", visible: !!e.getClientRects().length, disabled: !!e.disabled })).slice(0, 150);
    const adSelectors = ["iframe[src*='doubleclick']","iframe[src*='googlesyndication']","[data-ad]","[id*='ad-']","[class*=' ad-']"];
    const adMarkers = adSelectors.reduce((n,s) => { try { return n + document.querySelectorAll(s).length; } catch { return n; } }, 0);
    return { title:document.title, description:document.querySelector('meta[name="description"]')?.content || "", language:document.documentElement.lang || "", viewport:document.querySelector('meta[name="viewport"]')?.content || "", headings, links, controls, imageCount:document.images.length, adMarkers, documentHeight:document.documentElement.scrollHeight, viewportWidth:innerWidth, viewportHeight:innerHeight };
  });
}
async function execute(job) {
  let browser;
  try {
    browser = await chromium.launch({ headless:true, args:["--no-sandbox"] });
    const context = await browser.newContext({ viewport:job.device === "mobile" ? {width:390,height:844} : {width:1440,height:900}, isMobile:job.device === "mobile" });
    const queue = [job.url], visited = new Set(), origin = new URL(job.url).origin;
    job.status = "running";
    while (queue.length && job.results.length < job.maxPages) {
      const target = queue.shift();
      if (visited.has(target)) continue;
      visited.add(target);
      const page = await context.newPage();
      const consoleErrors = [], failedRequests = [];
      page.setDefaultNavigationTimeout(TIMEOUT);
      page.on("console", m => { if (m.type() === "error") consoleErrors.push(m.text().slice(0,250)); });
      page.on("requestfailed", r => failedRequests.push({url:r.url().slice(0,250),reason:r.failure()?.errorText || "failed"}));
      await page.route("**/*", async route => {
        const u = route.request().url();
        if (!/^https?:/.test(u)) return route.continue();
        try { await validateUrl(u); return route.continue(); } catch { return route.abort("blockedbyclient"); }
      });
      try {
        const response = await page.goto(target,{waitUntil:"domcontentloaded",timeout:TIMEOUT});
        if (job.autoScroll) await page.evaluate(async () => {
          const step = Math.max(400,Math.floor(innerHeight*.75));
          for(let y=0;y<document.documentElement.scrollHeight;y+=step){scrollTo(0,y);await new Promise(r=>setTimeout(r,100));}
          scrollTo(0,0);
        });
        const snapshot = await inspect(page);
        const timing = await page.evaluate(() => { const n=performance.getEntriesByType("navigation")[0]; return n ? {responseMs:Math.round(n.responseStart),domContentLoadedMs:Math.round(n.domContentLoadedEventEnd),loadMs:Math.round(n.loadEventEnd)} : {}; });
        const screenshot = job.screenshots ? await page.screenshot({type:"jpeg",quality:55}).then(b=>b.toString("base64")).catch(()=>null) : null;
        job.results.push({url:target,status:response?.status() ?? null,snapshot,timing,consoleErrors:consoleErrors.slice(0,20),failedRequests:failedRequests.slice(0,20),screenshot});
        if(job.mode==="deep") for(const item of snapshot.links){try{const u=new URL(item.href);if(u.origin===origin&&!visited.has(u.toString())&&queue.length<MAX_PAGES*3)queue.push(u.toString());}catch{}}
        if(job.refresh && job.results.length===1) await page.reload({waitUntil:"domcontentloaded",timeout:TIMEOUT}).catch(()=>{});
      } catch(error) { job.results.push({url:target,error:String(error.message||error).slice(0,400)}); }
      finally { await page.close().catch(()=>{}); }
      job.progress = Math.min(99,Math.round(job.results.length/job.maxPages*100));
    }
    job.status = "completed"; job.progress = 100;
  } catch(error) { job.status="failed"; job.error=String(error.message||error).slice(0,400); }
  finally { if(browser) await browser.close().catch(()=>{}); job.completedAt=new Date().toISOString(); }
}
app.get("/api/health",(_req,res)=>res.json({ok:true,service:"WebPilot Intelligence",version:"0.1.0",maxPages:MAX_PAGES}));
app.post("/api/scan",async(req,res)=>{
  try {
    const url=await validateUrl(String(req.body?.url||""));
    const mode=req.body?.mode==="deep"?"deep":"quick";
    const job={id:crypto.randomUUID(),url,mode,device:req.body?.device==="mobile"?"mobile":"desktop",maxPages:Math.min(MAX_PAGES,Math.max(1,Number(req.body?.maxPages||(mode==="deep"?20:1)))),autoScroll:req.body?.autoScroll!==false,screenshots:req.body?.screenshots!==false,refresh:req.body?.controlledRefresh===true,status:"queued",progress:0,createdAt:new Date().toISOString(),results:[]};
    jobs.set(job.id,job);
    res.status(202).json({id:job.id,status:job.status,statusUrl:"/api/jobs/"+job.id});
    execute(job);
  } catch(error) { res.status(400).json({error:error.message||"Invalid scan request"}); }
});
app.get("/api/jobs",(_req,res)=>res.json([...jobs.values()].slice(-50).reverse().map(({id,url,mode,status,progress,createdAt,completedAt})=>({id,url,mode,status,progress,createdAt,completedAt}))));
app.get("/api/jobs/:id",(req,res)=>{const job=jobs.get(req.params.id);if(!job)return res.status(404).json({error:"Job not found"});res.json(job);});
app.listen(PORT,"0.0.0.0",()=>console.log("WebPilot API listening on "+PORT));

import express from "express";
import { chromium } from "playwright";
import dns from "node:dns/promises";
import ipaddr from "ipaddr.js";
import crypto from "node:crypto";
import { chooseNextPages } from "./ai/orchestrator.js";
import { aiProviderStatus } from "./ai/provider-manager.js";
import { AUTONOMOUS_POLICY } from "./ai/action-policy.js";
import path from "node:path";
import { fileURLToPath } from "node:url";

const app=express(), PORT=Number(process.env.PORT||3000);
const MAX_PAGES=Math.min(100,Math.max(1,Number(process.env.MAX_PAGES||100)));
const TIMEOUT=Math.min(90000,Math.max(10000,Number(process.env.SCAN_TIMEOUT_MS||45000)));
const SUPABASE_URL=process.env.SUPABASE_URL, SUPABASE_KEY=process.env.SUPABASE_ANON_KEY;
const jobs=new Map(), activeByUser=new Map(), root=path.dirname(fileURLToPath(import.meta.url));
app.use(express.json({limit:"256kb"})); app.use(express.static(path.join(root,"../public")));

function publicIp(address){try{return ipaddr.parse(address).range()==="unicast"}catch{return false}}
async function validateUrl(raw){
 let u;try{u=new URL(raw)}catch{throw new Error("Enter a valid URL.")}
 if(!["http:","https:"].includes(u.protocol))throw new Error("Only HTTP and HTTPS URLs are supported.");
 if(u.username||u.password)throw new Error("URLs containing credentials are not allowed.");
 const host=u.hostname.toLowerCase().replace(/^\[|\]$/g,"");
 if(host==="localhost"||host.endsWith(".localhost")||host.endsWith(".local")||host.endsWith(".internal"))throw new Error("Local and internal hosts are blocked.");
 const records=await dns.lookup(host,{all:true,verbatim:true}).catch(()=>[]);
 if(!records.length||records.some(r=>!publicIp(r.address)))throw new Error("The URL must resolve only to public IP addresses.");
 return u.toString();
}
async function auth(req,res,next){
 if(!SUPABASE_URL||!SUPABASE_KEY)return res.status(503).json({error:"Authentication service is not configured."});
 const token=(req.headers.authorization||"").replace(/^Bearer\s+/i,"");
 if(!token)return res.status(401).json({error:"Sign in to use WebPilot."});
 try{
  const r=await fetch(SUPABASE_URL+"/auth/v1/user",{headers:{apikey:SUPABASE_KEY,Authorization:"Bearer "+token}});
  if(!r.ok)return res.status(401).json({error:"Session expired. Please sign in again."});
  req.user=await r.json();req.token=token;next();
 }catch{return res.status(503).json({error:"Could not verify your session."})}
}
async function db(req,table,method="GET",body=null,query=""){
 const r=await fetch(SUPABASE_URL+"/rest/v1/"+table+query,{
  method,headers:{apikey:SUPABASE_KEY,Authorization:"Bearer "+req.token,"Content-Type":"application/json",Prefer:"return=representation"},
  ...(body?{body:JSON.stringify(body)}:{})
 });
 const raw=await r.text();if(!r.ok)throw new Error("Database request failed ("+r.status+"): "+raw.slice(0,300));
 return raw?JSON.parse(raw):null;
}
async function addEvent(req,scanId,type,data={}){
 try{await db(req,"scan_events","POST",{scan_id:scanId,event_type:type,event_data:data})}catch(e){console.error("event_write_failed",e.message)}
}
async function uploadScreenshot(token,ownerId,scanId,index,base64){
 const objectPath=ownerId+"/"+scanId+"/page-"+index+".jpg";
 const response=await fetch(SUPABASE_URL+"/storage/v1/object/webpilot-screenshots/"+objectPath,{
  method:"POST",headers:{apikey:SUPABASE_KEY,Authorization:"Bearer "+token,"Content-Type":"image/jpeg","x-upsert":"true"},
  body:Buffer.from(base64,"base64")
 });
 if(!response.ok)throw new Error("Screenshot upload failed: "+response.status);
 return objectPath;
}
async function signedScreenshot(token,objectPath){
 const response=await fetch(SUPABASE_URL+"/storage/v1/object/sign/webpilot-screenshots/"+objectPath,{
  method:"POST",headers:{apikey:SUPABASE_KEY,Authorization:"Bearer "+token,"Content-Type":"application/json"},
  body:JSON.stringify({expiresIn:3600})
 });
 if(!response.ok)return null;
 const data=await response.json();
 return data.signedURL?.startsWith("http")?data.signedURL:SUPABASE_URL+"/storage/v1"+data.signedURL;
}
async function readPage(page){
 return page.evaluate(()=>({
  text:(document.body?.innerText||"").slice(0,18000),
  title:document.title,
  url:location.href
 }));
}
async function interactWithSafeButtons(page){
 const blocked=/(advert|sponsor|cookie|consent|accept all|reject all|subscribe|purchase|buy now|checkout|pay|login|log in|sign in|sign out|logout|delete|remove|submit|send|confirm|transfer|download|upload|share|post|publish|book now|place order)/i;
 const candidates=await page.locator("button,[role=button]").evaluateAll(nodes=>nodes.slice(0,80).map((el,index)=>({
  index,
  label:(el.innerText||el.getAttribute("aria-label")||el.getAttribute("title")||"").trim().slice(0,120),
  type:el.getAttribute("type")||"",
  disabled:!!el.disabled,
  visible:!!el.getClientRects().length,
  inForm:!!el.closest("form"),
  href:el.getAttribute("href")||""
 })));
 const actions=[];
 for(const item of candidates){
  if(actions.length>=3)break;
  if(!item.visible||item.disabled||item.inForm||item.href||item.type==="submit"||!item.label||blocked.test(item.label))continue;
  try{
   const el=page.locator("button,[role=button]").nth(item.index);
   await el.scrollIntoViewIfNeeded({timeout:1500});
   await el.click({timeout:1800});
   await page.waitForTimeout(350);
   const state=await readPage(page);
   actions.push({label:item.label,clicked:true,afterText:state.text.slice(0,2500),url:state.url});
  }catch{}
 }
 return actions;
}
async function inspect(page){
 return page.evaluate(()=>{
  const label=e=>(e.innerText||e.getAttribute("aria-label")||e.getAttribute("title")||"").trim().slice(0,200);
  const links=[...document.querySelectorAll("a[href]")].map(a=>({text:label(a),href:a.href})).filter(x=>/^https?:/.test(x.href)).slice(0,250);
  const headings=[...document.querySelectorAll("h1,h2,h3")].map(h=>({level:h.tagName,text:label(h)})).slice(0,80);
  const controls=[...document.querySelectorAll("button,input,select,textarea,[role=button]")].map(e=>({tag:e.tagName,label:label(e)||e.getAttribute("placeholder")||"",type:e.getAttribute("type")||"",visible:!!e.getClientRects().length,disabled:!!e.disabled})).slice(0,150);
  const selectors=["iframe[src*='doubleclick']","iframe[src*='googlesyndication']","[data-ad]","[id*='ad-']","[class*=' ad-']"];
  const adMarkers=selectors.reduce((n,s)=>{try{return n+document.querySelectorAll(s).length}catch{return n}},0);
  return {title:document.title,description:document.querySelector('meta[name=description]')?.content||"",language:document.documentElement.lang||"",viewport:document.querySelector('meta[name=viewport]')?.content||"",headings,links,controls,imageCount:document.images.length,adMarkers,documentHeight:document.documentElement.scrollHeight,viewportWidth:innerWidth,viewportHeight:innerHeight};
 });
}
async function execute(job,token){
 let browser;
 try{
  browser=await chromium.launch({headless:true,args:["--no-sandbox"]});
  const context=await browser.newContext({viewport:job.device==="mobile"?{width:390,height:844}:{width:1440,height:900},isMobile:job.device==="mobile"});
  const queue=[job.url],visited=new Set(),origin=new URL(job.url).origin;
  job.status="running";await updateJob(job,token,"running",null);
  await addEvent({token},job.id,"scan_started",{url:job.url,mode:job.mode});
  while(queue.length&&job.results.length<job.maxPages){
   const target=queue.shift();if(visited.has(target))continue;visited.add(target);
   const page=await context.newPage(),consoleErrors=[],failedRequests=[];
   page.setDefaultNavigationTimeout(TIMEOUT);
   page.on("console",m=>{if(m.type()==="error")consoleErrors.push(m.text().slice(0,250))});
   page.on("requestfailed",r=>failedRequests.push({url:r.url().slice(0,250),reason:r.failure()?.errorText||"failed"}));
   await page.route("**/*",async route=>{
    const u=route.request().url();if(!/^https?:/.test(u))return route.continue();
    try{await validateUrl(u);return route.continue()}catch{return route.abort("blockedbyclient")}
   });
   try{
    const response=await page.goto(target,{waitUntil:"domcontentloaded",timeout:TIMEOUT});
    if(job.autoScroll)await page.evaluate(async()=>{const step=Math.max(400,Math.floor(innerHeight*.75));for(let y=0;y<document.documentElement.scrollHeight;y+=step){scrollTo(0,y);await new Promise(r=>setTimeout(r,100))}scrollTo(0,0)});
    const snapshot=await inspect(page);
    const initialRead=await readPage(page);
    const buttonActions=await interactWithSafeButtons(page);
    const timing=await page.evaluate(()=>{const n=performance.getEntriesByType("navigation")[0];return n?{responseMs:Math.round(n.responseStart),domContentLoadedMs:Math.round(n.domContentLoadedEventEnd),loadMs:Math.round(n.loadEventEnd)}:{}});
    const screenshot=job.screenshots?await page.screenshot({type:"jpeg",quality:55}).then(b=>b.toString("base64")).catch(()=>null):null;
    const screenshotPath=screenshot?await uploadScreenshot(token,job.ownerId,job.id,job.results.length+1,screenshot).catch(e=>{console.error("screenshot_storage_failed",e.message);return null}):null;
    let refreshedRead=null;
    if(job.refresh&&job.results.length===0){
      await page.reload({waitUntil:"domcontentloaded",timeout:TIMEOUT}).catch(()=>{});
      refreshedRead=await readPage(page).catch(()=>null);
    }
    job.results.push({url:target,status:response?.status()??null,snapshot,read:{initial:initialRead,buttonActions,afterRefresh:refreshedRead},timing,consoleErrors:consoleErrors.slice(0,20),failedRequests:failedRequests.slice(0,20),screenshotPath});
    if(job.mode==="deep"){
      const plan=await chooseNextPages({
        currentUrl:target,title:snapshot.title,headings:snapshot.headings,links:snapshot.links,bodyText:initialRead.text,
        visited:[...visited],remaining:Math.max(0,job.maxPages-job.results.length-queue.length)
      });
      job.aiPlan={provider:plan.provider||"deterministic-fallback",reason:plan.reason,selectedLinks:plan.urls.length};
      await addEvent({token},job.id,"ai_plan",job.aiPlan);
      for(const nextUrl of plan.urls){
        try{const u=new URL(nextUrl);if(u.origin===origin&&!visited.has(u.toString())&&!queue.includes(u.toString())&&queue.length<MAX_PAGES*3)queue.push(u.toString())}catch{}
      }
    }
   }catch(e){job.results.push({url:target,error:String(e.message||e).slice(0,400)})}
   finally{await page.close().catch(()=>{})}
   job.progress=Math.min(99,Math.round(job.results.length/job.maxPages*100));
   await updateJob(job,token,"running",null);
  }
  job.status="completed";job.progress=100;
  const safeResult=job.results;
  await updateJob(job,token,"completed",{pages:safeResult,summary:{pagesScanned:safeResult.length,adMarkers:safeResult.reduce((n,p)=>n+(p.snapshot?.adMarkers||0),0),browserErrors:safeResult.reduce((n,p)=>n+(p.consoleErrors?.length||0)+(p.failedRequests?.length||0),0)}});
  await addEvent({token},job.id,"scan_completed",{pages:job.results.length});
 }catch(e){
  job.status="failed";job.error=String(e.message||e).slice(0,400);
  await updateJob(job,token,"failed",null,job.error);
  await addEvent({token},job.id,"scan_failed",{message:job.error});
 }finally{
  if(browser)await browser.close().catch(()=>{});
  job.completedAt=new Date().toISOString();
  activeByUser.set(job.ownerId,Math.max(0,(activeByUser.get(job.ownerId)||1)-1));
 }
}
async function updateJob(job,token,status,result,error=null){
 try{
  const payload={status,...(result?{result}:{}),...(error?{error_message:error}:{}),...(status==="running"&&!job.startedAt?{started_at:new Date().toISOString()}:{}),...(status==="completed"||status==="failed"?{completed_at:new Date().toISOString()}: {})};
  const r=await fetch(SUPABASE_URL+"/rest/v1/scan_jobs?id=eq."+job.id,{method:"PATCH",headers:{apikey:SUPABASE_KEY,Authorization:"Bearer "+token,"Content-Type":"application/json",Prefer:"return=minimal"},body:JSON.stringify(payload)});
  if(!r.ok)console.error("scan_job_update_failed",r.status,(await r.text()).slice(0,250));
 }catch(e){console.error("scan_job_update_failed",e.message)}
}
app.get("/api/health",(_req,res)=>res.json({ok:true,service:"WebPilot Intelligence",version:"0.3.0",browserEngine:"Playwright Chromium",maxPages:MAX_PAGES,authConfigured:Boolean(SUPABASE_URL&&SUPABASE_KEY)}));
app.get("/api/ai/status",auth,(_req,res)=>res.json({ ...aiProviderStatus(), autonomousMode:true, browserWorkers:2, policy:AUTONOMOUS_POLICY }));
app.post("/api/scan",auth,async(req,res)=>{
 try{
  const active=activeByUser.get(req.user.id)||0;if(active>=2)return res.status(429).json({error:"Maximum two concurrent scans per account."});
  const url=await validateUrl(String(req.body?.url||""));
  const mode=req.body?.mode==="deep"?"deep":"quick";
  const job={id:crypto.randomUUID(),ownerId:req.user.id,url,mode,device:req.body?.device==="mobile"?"mobile":"desktop",maxPages:Math.min(MAX_PAGES,Math.max(1,Number(req.body?.maxPages||(mode==="deep"?20:1)))),autoScroll:req.body?.autoScroll!==false,screenshots:req.body?.screenshots===true,refresh:req.body?.controlledRefresh===true,status:"queued",progress:0,createdAt:new Date().toISOString(),results:[]};
  const row={id:job.id,owner_id:req.user.id,submitted_url:url,normalized_url:url,scan_mode:mode,status:"queued",requested_options:{device:job.device,maxPages:job.maxPages,autoScroll:job.autoScroll,screenshots:job.screenshots,controlledRefresh:job.refresh}};
  await db(req,"scan_jobs","POST",row);
  jobs.set(job.id,job);activeByUser.set(req.user.id,active+1);
  res.status(202).json({id:job.id,status:job.status,statusUrl:"/api/jobs/"+job.id});
  execute(job,req.token);
 }catch(e){res.status(400).json({error:e.message||"Invalid scan request"})}
});
app.get("/api/jobs",auth,async(req,res)=>{
 try{const rows=await db(req,"scan_jobs","GET",null,"?select=id,submitted_url,scan_mode,status,created_at,completed_at&order=created_at.desc&limit=50");res.json(rows.map(x=>({id:x.id,url:x.submitted_url,mode:x.scan_mode,status:x.status,createdAt:x.created_at,completedAt:x.completed_at})))}
 catch(e){res.status(500).json({error:e.message})}
});
app.get("/api/jobs/:id",auth,async(req,res)=>{
 try{
  const rows=await db(req,"scan_jobs","GET",null,"?id=eq."+encodeURIComponent(req.params.id)+"&select=*");
  if(!rows.length)return res.status(404).json({error:"Scan job not found"});
  const local=jobs.get(req.params.id),row=rows[0],saved=row.result||{};
  const results=local?.results||saved.pages||[];
  for(const item of results){if(item.screenshotPath)item.screenshotUrl=await signedScreenshot(req.token,item.screenshotPath)}
  res.json({id:row.id,url:row.submitted_url,mode:row.scan_mode,status:row.status,createdAt:row.created_at,completedAt:row.completed_at,progress:row.status==="completed"?100:local?.progress||0,results,summary:saved.summary||null,error:row.error_message||local?.error||null});
 }catch(e){res.status(500).json({error:e.message})}
});

app.post("/api/browser-worker/scan",auth,async(req,res)=>{
 try{
  if(!process.env.BROWSER_WORKER_URL||!process.env.BROWSER_WORKER_KEY)return res.status(503).json({error:"Browser worker is not configured."});
  const r=await fetch(process.env.BROWSER_WORKER_URL+"/scan",{method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+process.env.BROWSER_WORKER_KEY},body:JSON.stringify({url:req.body?.url,max_pages:Math.min(20,Math.max(1,Number(req.body?.maxPages||5))),device:req.body?.device==="mobile"?"mobile":"desktop",auto_scroll:req.body?.autoScroll!==false,screenshots:req.body?.screenshots===true})});
  const data=await r.json();if(!r.ok)return res.status(r.status).json(data);res.status(202).json(data);
 }catch(e){res.status(502).json({error:"Browser worker unavailable: "+String(e.message||e).slice(0,200)})}
});
app.get("/api/browser-worker/jobs/:id",auth,async(req,res)=>{
 try{
  if(!process.env.BROWSER_WORKER_URL||!process.env.BROWSER_WORKER_KEY)return res.status(503).json({error:"Browser worker is not configured."});
  const r=await fetch(process.env.BROWSER_WORKER_URL+"/jobs/"+encodeURIComponent(req.params.id),{headers:{Authorization:"Bearer "+process.env.BROWSER_WORKER_KEY}});
  const data=await r.json();res.status(r.status).json(data);
 }catch(e){res.status(502).json({error:"Browser worker unavailable: "+String(e.message||e).slice(0,200)})}
});

app.listen(PORT,"0.0.0.0",()=>console.log("WebPilot API listening on "+PORT));

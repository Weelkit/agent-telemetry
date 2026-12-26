/** The page of `inspect`. Everything about visitors is set with `textContent`, because visitors choose it. */

const CSS = `
:root{color-scheme:light dark;--bg:light-dark(#fbfbfa,#161615);--panel:light-dark(#fff,#1f1f1d);--ink:light-dark(#1b1b19,#ecebe6);--soft:light-dark(#63625c,#a3a199);--line:light-dark(#e3e2dc,#33322f);
--good:light-dark(#0b6b3a,#6fd39b);--warn:light-dark(#8a5300,#f0b45c);--bad:light-dark(#a32020,#ff9a90);--info:light-dark(#1d4f9c,#93bdf8)}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 ui-sans-serif,system-ui,sans-serif}
header,main{max-width:1180px;margin:0 auto;padding:20px}h1{font-size:18px;margin:0 0 4px}h2{font-size:13px;margin:18px 0 6px}p{margin:0 0 10px;color:var(--soft)}
code,pre,.mono{font-family:ui-monospace,Menlo,monospace;font-size:12.5px}a{color:var(--info)}
nav{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px}button{font:inherit;color:inherit;background:var(--panel);border:1px solid var(--line);border-radius:6px;padding:6px 11px;cursor:pointer}
button:hover{border-color:var(--soft)}:focus-visible{outline:2px solid var(--info);outline-offset:2px}
main{display:grid;grid-template-columns:minmax(0,3fr) minmax(0,2fr);gap:20px;padding-top:0}@media(max-width:820px){main{grid-template-columns:minmax(0,1fr)}}
ol{list-style:none;margin:0;padding:0;border-top:1px solid var(--line)}li button{display:grid;grid-template-columns:70px minmax(0,1fr) auto;gap:12px;align-items:baseline;width:100%;text-align:left;border:0;border-bottom:1px solid var(--line);border-radius:0;background:none;padding:9px 6px}
li button[aria-pressed=true]{background:var(--panel)}.path{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.time{color:var(--soft)}
.good{color:var(--good)}.warn{color:var(--warn)}.bad{color:var(--bad)}.info{color:var(--info)}.none{color:var(--soft)}
aside{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:16px;align-self:start;position:sticky;top:16px}
ul{margin:0;padding-left:18px}pre{overflow:auto;max-height:50vh;margin:0;white-space:pre-wrap;overflow-wrap:anywhere}#empty{padding:24px 6px}`;

/** Runs in the browser. */
const JS = `
const WHY={signature:"Its signature was checked with the operator's published key.",address:"Its address is on the operator's published list.",platform:"The hosting platform verified it.",
old_list:"The list is over 90 days old, so the address may belong to somebody else by now.",claimed_only:"It says so itself. Nothing proves it.",signature_replayed:"This signature was used before.",spoofed_identity:"It names a crawler, but the operator's complete list does not have its address.",
declared_automation:"The browser says that it is automated.",http_library:"This is an HTTP library, not a browser.",mcp:"It speaks MCP.",input:"The page reported a real click, key press or scroll.",
no_input:"The page was open, and nobody used it yet.",client_changed:"The page event came from another address or browser than the request. Phones do that, and so do caches.",client_unchecked:"The server does not know the visitor's address, so nobody can say whether page and request belong together. See trustProxy.",unsure_at_edge:"The request did not show for certain that this is a browser.",
no_page_event:"A browser asked for the page, but the page reported nothing.",no_token:"There is no visit token, so anybody could have sent this.",browser_cache:"The browser showed its own copy of the page.",expired_token:"The visit token is genuine, but over 48 hours old.",
bad_token:"The visit token was not made by this site.",shared_token:"More than one page load had this token, so a cache served the page.",too_many_pages:"One visitor has far too many views of this page."};
const EVIDENCE={fm_navigate:"Sec-Fetch headers: somebody opened a page",fm_navigate_legacy:"Sec-Fetch-Mode as older Chromium sends it",fm_service_worker:"Loaded through the site's service worker",al_present:"Accept-Language is set",
chua_coherent:"Client Hints fit the User-Agent",chua_missing_on_chromium:"Client Hints are missing",ua_headless_brand:"User-Agent names a headless browser",known_http_client_ua:"User-Agent names an HTTP library",
undici_fetch_headers:"Header shape of fetch() in Node.js",asks_for_markdown:"Accept header asks for Markdown first",ua_unknown_product:"User-Agent includes an unfamiliar product token",platform_low_bot_score:"Platform reported a low bot score",
ip_range_verified:"Address found on the operator's list",ip_range_mismatch:"Address not on the operator's complete list",ip_range_unlisted_non_exhaustive:"Address not on a list that is known to be partial",
client_ip_not_public:"The client address is private, so it cannot be checked",client_ip_unproven:"The client could have chosen its address",ua_claimed_unverified:"Named in the User-Agent, not checked",ua_claimed_no_snapshot:"Named in the User-Agent, no bundled address list for it",sig_verified:"Signature is valid",missing_ua:"No User-Agent",plain_http_no_fm:"No Sec-Fetch headers, which is normal without https",ip_range_no_v6_coverage:"The list has no IPv6 addresses",snapshot_stale:"The bundled list is too old to accuse anybody",insufficient_browser_evidence:"Too little to go by"};
const COLOR=u=>{const l=u.label;if(u.state==="provisional")return"none";if(l.label==="automation")return"bad";if(l.label==="unknown")return"none";if(l.label.startsWith("browser_"))return"info";return l.confidence==="verified"?"good":"warn"};
const $=id=>document.getElementById(id),rows=new Map();let picked;
const el=(tag,text,cls)=>{const e=document.createElement(tag);if(text!==undefined)e.textContent=text;if(cls)e.className=cls;return e};
const name=u=>u.state==="provisional"?"waiting for the page":(u.label.agent?u.label.agent.name+", "+(u.label.confidence==="weak"?"claimed":u.label.confidence):u.label.label.replaceAll("_"," "));
function row(u){const b=el("button");b.type="button";b.append(el("span",new Date(u.event.ts).toLocaleTimeString([],{hour12:false}),"time mono"));
const what=u.kind==="page"?"page "+u.event.page.path:u.event.request.method+" "+u.event.request.path+" "+(u.event.request.status??"");b.append(el("span",what,"path mono"),el("span",name(u),COLOR(u)));
b.setAttribute("aria-pressed",String(picked===u.key));b.onclick=()=>{picked=u.key;for(const r of rows.values())r.b.setAttribute("aria-pressed",String(r.u.key===picked));show(u)};return b}
function show(u){const a=$("detail");a.replaceChildren();a.append(el("h1",name(u)));a.append(el("p",u.state==="provisional"?"Not decided yet.":"Confidence: "+u.label.confidence+(u.label.series?". Counted as: "+u.label.series.replace("_"," "):"")));
const why=el("ul");for(const r of u.label.reasons)why.append(el("li",WHY[r]??r));if(why.children.length)a.append(el("h2","Why"),why);
const ev=(u.event.client?.evidence??[]);if(ev.length){const list=el("ul");for(const code of ev){const[c]=code.split(":");list.append(el("li",(EVIDENCE[c]??c)+" ("+code.split(":")[1]+")"))}a.append(el("h2","Evidence"),list)}
if(u.event.signature?.reason)a.append(el("h2","Signature"),el("p",u.event.signature.outcome+": "+u.event.signature.reason));a.append(el("h2","Event"),el("pre",JSON.stringify(u.event,null,2)))}
new EventSource("/events").onmessage=m=>{for(const u of JSON.parse(m.data)){u.key=u.kind+" "+u.id;const old=rows.get(u.key),li=old?old.li:el("li"),b=row(u);li.replaceChildren(b);rows.set(u.key,{li,b,u});if(!old)$("list").prepend(li);if(picked===u.key)show(u)}
while($("list").children.length>300)$("list").lastChild.remove();$("empty").hidden=rows.size>0};
for(const b of document.querySelectorAll("[data-as]"))b.onclick=async()=>{const r=await fetch("/replay?as="+b.dataset.as,{method:"POST"});$("note").textContent=r.ok?"":await r.text()};`;

const escape = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

export function inspectorPage(o: { nonce: string; visitors: Record<string, string>; origin: string; target?: string }): string {
  const buttons = Object.entries(o.visitors).map(([id, text]) => `<button type="button" data-as="${id}">${escape(text)}</button>`).join("");
  const intro = o.target
    ? `The buttons send requests to <code>${escape(o.target)}</code>.`
    : `Open the <a href="/shop" target="_blank" rel="opener">demo shop</a> in a new tab, or send a request:`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Agent telemetry inspector</title><style nonce="${o.nonce}">${CSS}</style></head>
<body><header><h1>Who is visiting?</h1><p>${intro}</p><nav aria-label="Send a request as">${buttons}</nav><p id="note" role="status"></p></header>
<main><section aria-label="Requests and page views"><ol id="list"></ol><p id="empty">Nothing yet. To see your own app here, start it with<br><code>WEELKIT_ENDPOINT=${escape(o.origin)}/ingest WEELKIT_INGEST_KEY=local</code></p></section>
<aside id="detail" aria-live="polite"><p>Pick a line to see how its label came about.</p></aside></main><script nonce="${o.nonce}">${JS}</script></body></html>`;
}

export function shopPage(path: string): string {
  const title = { "/shop": "Demo shop", "/shop/pricing": "Pricing", "/shop/docs": "Docs" }[path] ?? "Not found";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><script defer src="/_a/b.js"></script></head>
<body style="font:16px/1.6 system-ui;max-width:40rem;margin:3rem auto;padding:0 1rem;min-height:160vh"><h1>${title}</h1><nav><a href="/shop">Home</a> · <a href="/shop/pricing">Pricing</a> · <a href="/shop/docs">Docs</a></nav>
<p>Click, scroll or type, then switch back to the inspector.</p><button type="button">A button</button></body></html>`;
}

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
let n = 0; const ok = (c, m) => { assert.ok(c, m); n++; };
// Shared timeout machinery
ok(html.includes("const SAVE_TIMEOUT_MS=20000"), "20s save timeout");
ok(html.includes("function withTimeout("), "withTimeout helper");
ok(html.includes("function fetchTimeout("), "fetchTimeout helper");
ok(html.includes("new AbortController()"), "AbortController fallback, not AbortSignal.timeout only");
ok(!html.includes("AbortSignal.timeout?"), "no unsupported-browser timeout gap");
// sbApi bounded: session + request
ok(html.includes("withTimeout(sb.auth.getSession(),10000)"), "getSession bounded");
ok(html.includes("await fetchTimeout(path,"), "sbApi fetch bounded");
// Busy-button safety net
ok(html.includes("_busySince"), "busy watchdog present");
ok(html.includes("Date.now()-since>30000"), "30s busy recovery");
ok(html.includes("That took too long and may not have saved."), "clear timeout message EN");
ok(html.includes("n'a peut-être pas été enregistré"), "clear timeout message FR");
// Save-section watchdog reports error, not silent reset
ok(html.includes("Couldn't save — it took too long. Please try again."), "save watchdog error copy");
ok(!html.includes("sec.refresh();}},12000)"), "old silent 12s watchdog gone");
// Auth bounded + busy state
for (const call of ["signInWithPassword","signUp","resetPasswordForEmail","updateUser","resend","signInWithIdToken","signInWithOAuth"])
  ok(html.includes("authCall(sb.auth."+call), call+" time-bounded");
ok(html.includes('submitBtn.textContent="Please wait…"'), "auth busy label");
ok(html.includes("submitBtn.disabled=false;submitBtn.textContent=submitLabel"), "auth finally re-enable");
// Direct fetches bounded
ok((html.match(/[^a-zA-Z]fetch\("\/api\//g)||[]).length===1 && html.includes("analytics_event"), "only fire-and-forget analytics fetch unbounded");
ok(html.includes('fetchTimeout("/api/create-checkout?turnstile=1",null,10000)'), "turnstile config bounded");
// Service-area pins hand buttons back
ok(html.includes('finally{if(add.isConnected){add.disabled=false;add.textContent="Add pin";}}'), "pin add finally");
ok(html.includes("finally{if(btn.isConnected)btn.disabled=false;}"), "pin remove finally");
// Simulate withTimeout recovery against a never-resolving promise
const start = html.indexOf("function withTimeout(");
const end = html.indexOf("function fetchTimeout(");
const withTimeout = eval("("+html.slice(start,end).trim().replace("function withTimeout","function")+")");
await assert.rejects(withTimeout(new Promise(()=>{}),50), /timed out/); n++;
assert.equal(await withTimeout(Promise.resolve(42),1000),42); n++;
console.log("save-no-hang: "+n+" checks passed");

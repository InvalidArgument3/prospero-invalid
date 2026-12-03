#!/usr/bin/env node
// antigravity-bridge's ACP server, built into Prospero: the local
// OpenAI-format server on 127.0.0.1:17843 that runs `agy acp` for a
// kind antigravity endpoint, a Prospero session and directory at a
// time. Prospero writes it to its state directory and runs it with
// node, so an antigravity endpoint works with nothing to install.
//
// From https://git.ramshacklegame.com/InvalidMiscProjects/antigravity-bridge
// (MIT, Copyright (c) 2026 Jakevin): see antigravity-bridge.LICENSE.
// ACP-backed OpenAI-compatible server: each chat completion is run by the
// official Antigravity CLI (`agy acp --stdio`), which does its own tool
// calls. `X-Prospero-Cwd` picks the working directory and
// `X-Prospero-Session` keeps one agy session per Prospero session.
import http from "node:http";
import { spawn, execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

const [nodeMajor] = process.versions.node.split(".").map(Number);
if (nodeMajor < 18) {
  console.error(`antigravity-bridge requires Node.js 18+ (found v${process.versions.node})`);
  process.exit(1);
}

const PORT = Number(process.env.ACP_BRIDGE_PORT || 17843);
const AGY = process.env.AGY ||
  [path.join(os.homedir(), "AppData/Local/agy/bin/agy.exe"), "agy"]
    .find(p => p === "agy" || fs.existsSync(p));
const MODEL = process.env.ACP_BRIDGE_MODEL || "gemini-4-neon-high";

class AcpSession {
  constructor(cwd, key) {
    this.cwd = cwd;
    this.key = key;
    this.next = 0;
    this.pending = new Map();
    this.waiters = [];
    this.models = null;
    this.proc = spawn(AGY, ["acp", "--stdio", "--dangerously-skip-permissions"], {
      cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
    });
    this.proc.stdout.setEncoding("utf8");
    let buf = "";
    this.proc.stdout.on("data", d => {
      buf += d;
      for (let i; (i = buf.indexOf("\n")) >= 0; ) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        if (m.id && (m.result || m.error)) {
          const w = this.pending.get(m.id);
          if (w) { this.pending.delete(m.id); w(m); }
        } else if (m.method && m.id != null && m.method !== "session/update") {
          this.reply(m.id, m.method === "session/request_permission"
            ? { outcome: { outcome: "selected", optionId: "allow_once" } } : {});
        } else if (m.method === "session/update") {
          for (const w of this.waiters) w(m);
        }
      }
    });
    this.proc.stderr.on("data", () => {});
  }
  send(o) { this.proc.stdin.write(JSON.stringify(o) + "\n"); }
  reply(id, result) { this.send({ jsonrpc: "2.0", id, result }); }
  call(method, params, timeout = 10 * 60_000) {
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error(method + " timed out")); }, timeout);
      this.pending.set(id, m => { clearTimeout(t); m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result); });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }
  async init() {
    if (this.sid) return;
    await this.call("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    });
    const s = await this.call("session/new", { cwd: this.cwd, mcpServers: [], _meta: { modelId: this.model || MODEL } });
    this.sid = s.sessionId;
    this.modelList = s.models?.availableModels || [];
    this.models = this.modelList.map(m => m.modelId);
  }
  async prompt(text, onUpdate) {
    await this.init();
    if (this.model && this.model !== this.applied) {
      try { await this.call("session/set_model", { sessionId: this.sid, modelId: this.model }); this.applied = this.model; } catch {}
    }
    this.waiters.push(onUpdate);
    try {
      return await this.call("session/prompt", {
        sessionId: this.sid, prompt: [{ type: "text", text }],
      }, 30 * 60_000);
    } finally {
      this.waiters = this.waiters.filter(w => w !== onUpdate);
    }
  }
  kill() { try { this.proc.kill(); } catch {} }
}

const sessions = new Map();
function sessionFor(cwd, key, model) {
  const id = cwd + "\0" + key;
  let s = sessions.get(id);
  if (!s || s.proc.exitCode !== null) { s = new AcpSession(cwd, key); sessions.set(id, s); }
  s.model = model;
  return s;
}

function lastUser(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "user") continue;
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) return m.content.filter(p => p.type === "text").map(p => p.text).join("\n");
  }
  return "";
}

function sse(res, ctx, delta, finish = null, usage = null, extra = null) {
  const chunk = {
    id: ctx.id, object: "chat.completion.chunk", created: ctx.created, model: ctx.model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  };
  if (usage) chunk.usage = usage;
  if (extra) Object.assign(chunk, extra);
  res.write(`data: ${JSON.stringify(chunk)}\n\n`);
}

function normPath(p) {
  if (!p || typeof p !== "string") return "";
  return /^\/[A-Za-z]:\//.test(p) ? p.slice(1) : p;
}

function mapAcpTool(u) {
  const a = u.args || u.rawInput || {};
  const loc = normPath(u.locations?.[0]?.path || a.Path || a.path || a.file_path || "");
  const rawName = u.name || "";
  if (rawName === "read_file" || u.kind === "read") {
    return { name: "read", args: JSON.stringify({ path: loc || u.title || "" }) };
  }
  if (rawName === "edit_file" || u.kind === "edit") {
    return { name: "edit", args: JSON.stringify({ path: loc || u.title || "" }) };
  }
  if (rawName === "write_file") {
    return { name: "write", args: JSON.stringify({ path: loc || u.title || "" }) };
  }
  if (rawName === "run_command" || u.kind === "execute") {
    return { name: "shell", args: JSON.stringify({ command: a.CommandLine || a.command || u.title || "" }) };
  }
  if (rawName === "search_web") {
    return { name: "web_search", args: JSON.stringify({ query: a.query || u.title || "" }) };
  }
  if (rawName === "invoke_subagent") {
    return { name: "task", args: JSON.stringify({ description: a.Role || u.title || "" }) };
  }
  return { name: rawName || u.kind || "tool", args: u.title || JSON.stringify(a) };
}

function acpToolOutput(u) {
  let text = "";
  if (Array.isArray(u.content)) {
    text = u.content.map(c => c?.content?.text ?? c?.text ?? "").filter(Boolean).join("\n");
  }
  if (!text && u.rawOutput != null) {
    if (typeof u.rawOutput === "string") text = u.rawOutput;
    else if (typeof u.rawOutput.output === "string") text = u.rawOutput.output;
    else { try { text = JSON.stringify(u.rawOutput); } catch {} }
  }
  const bytes = Buffer.byteLength(text, "utf8");
  if (text.length > 16384) text = text.slice(0, 16384) + "\n…(truncated)";
  const exit = typeof u.rawOutput?.exit_code === "number" ? u.rawOutput.exit_code : undefined;
  return { text, bytes, exit };
}

const TOKEN = path.join(os.homedir(), ".gemini", "jetski-standalone-oauth-token");
let login = { proc: null, log: [], done: false, code: null, opened: false };
const stats = { since: Date.now(), requests: 0, models: {} };
function noteStats(model, usage, ms) {
  const m = stats.models[model] || (stats.models[model] = { requests: 0, in: 0, out: 0, cached: 0, thinking: 0, ms: 0 });
  stats.requests++;
  m.requests++;
  m.in += usage?.prompt_tokens || 0;
  m.out += usage?.completion_tokens || 0;
  m.cached += usage?.prompt_tokens_details?.cached_tokens || 0;
  m.thinking += usage?.completion_tokens_details?.reasoning_tokens || 0;
  m.ms += ms || 0;
}
function statsHtml() {
  const rows = Object.entries(stats.models).sort((a, b) => b[1].in - a[1].in)
    .map(([id, m]) => `<tr><td>${id}</td><td>${m.requests}</td><td>${m.in}</td><td>${m.out}</td>` +
      `<td>${m.cached}</td><td>${m.thinking}</td><td>${(m.ms / 1000).toFixed(1)}s</td></tr>`).join("");
  return `<!doctype html><meta charset=utf-8><title>ACP usage</title>
<style>body{font:15px/1.5 system-ui;background:#181a1f;color:#dfe3ea;max-width:900px;margin:40px auto;padding:0 16px}
table{border-collapse:collapse;width:100%}th,td{text-align:right;padding:6px 10px;border-bottom:1px solid #2b303a}
th:first-child,td:first-child{text-align:left}th{color:#9aa3b2;font-weight:600}</style>
<h1>ACP usage</h1><p>Since ${new Date(stats.since).toLocaleString()} — ${stats.requests} requests</p>
<table><tr><th>model</th><th>requests</th><th>in</th><th>out</th><th>cached</th><th>thinking</th><th>time</th></tr>${rows}</table>`;
}

function agyInfo() {
  const exists = AGY !== "agy" ? fs.existsSync(AGY) : true;
  let version = "";
  try { version = execFileSync(AGY, ["--version"], { encoding: "utf8" }).trim(); } catch {}
  return { path: AGY, exists, version, signedIn: fs.existsSync(TOKEN) };
}

// The Google page, in the browser of the machine the bridge runs on
function openBrowser(url) {
  const cmd  = process.platform === "darwin" ? "open"
             : process.platform === "win32"  ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  try {
    const p = spawn(cmd, args, { stdio: "ignore", detached: true, windowsHide: true });
    p.on("error", () => {});
    p.unref();
  } catch {}
}

function startLogin() {
  if (login.proc) return;
  login = { proc: null, log: [], done: false, code: null, opened: false };
  // stdin stays open: the code pasted on the page goes to agy through it
  const p = spawn(AGY, ["acp", "--login"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  login.proc = p;
  const add = d => {
    for (const line of String(d).split(/\r?\n/)) {
      if (!line.trim()) continue;
      login.log.push(line);
      const m = line.match(/https:\/\/\S+/);
      if (m && !login.opened) {
        login.opened = true;  // this machine's browser, where the sign-in happens
        openBrowser(m[0]);
      }
    }
  };
  p.stdout.setEncoding("utf8"); p.stderr.setEncoding("utf8");
  p.stdout.on("data", add); p.stderr.on("data", add);
  p.on("exit", code => { login.done = true; login.code = code; login.proc = null; });
  p.on("error", e => { login.log.push(String(e)); login.done = true; login.code = -1; login.proc = null; });
}

const LOGIN_PAGE = `<!doctype html><meta charset=utf-8><title>Antigravity sign-in</title>
<style>body{font:15px/1.5 system-ui;background:#181a1f;color:#dfe3ea;max-width:720px;margin:40px auto;padding:0 16px}
button{font:inherit;padding:8px 14px;border-radius:6px;border:1px solid #4a5160;background:#2a2f3a;color:inherit;cursor:pointer}
pre{background:#11131a;padding:12px;border-radius:8px;min-height:80px;white-space:pre-wrap}
input{font:inherit;padding:8px 10px;border-radius:6px;border:1px solid #4a5160;background:#11131a;color:inherit;width:56%}
a{color:#8ab4f8}</style>
<h1>Antigravity CLI</h1>
<p id=status>checking...</p>
<p>Prospero uses Google's own <b>agy</b> for this endpoint. Signing in here signs in the CLI; the Google page opens in your browser.</p>
<p><button id=go>Sign in with Google</button></p>
<p id=linkwrap hidden><a id=link target=_blank rel=noreferrer></a></p>
<p id=codewrap hidden><input id=code placeholder="the authorization code, or the URL you landed on">
<button id=send>Finish sign-in</button></p>
<pre id=log></pre>
<script>
const st=document.getElementById('status'), log=document.getElementById('log');
async function status(){const s=await (await fetch('/agy/status')).json();
 st.textContent = (s.exists? 'agy '+s.version+' at '+s.path : 'agy not found: install it from https://antigravity.google/download') +
   (s.signedIn? ' — signed in' : ' — not signed in yet');}
let i=0;
const send=document.getElementById('send'), code=document.getElementById('code'),
      codewrap=document.getElementById('codewrap'), linkwrap=document.getElementById('linkwrap'),
      link=document.getElementById('link');
async function poll(){const r=await (await fetch('/agy/login/log?i='+i)).json();
 if(r.lines.length){i=r.i;log.textContent+=r.lines.join('\\n')+'\\n';log.scrollTop=1e9;
  for(const line of r.lines){const m=line.match(/https:\\/\\/\\S+/);
   if(m&&linkwrap.hidden){link.href=m[0];link.textContent=m[0];linkwrap.hidden=false;}}}
 if(r.done){status(); document.getElementById('go').disabled=false;codewrap.hidden=true;}
 else {codewrap.hidden=false;setTimeout(poll,800);}}
document.getElementById('go').onclick=async()=>{log.textContent='';i=0;linkwrap.hidden=true;
 document.getElementById('go').disabled=true;
 const r=await (await fetch('/agy/login',{method:'POST'})).json(); if(r.err){log.textContent=r.err;document.getElementById('go').disabled=false;return;} poll();};
send.onclick=async()=>{const v=code.value.trim(); if(!v){log.textContent+='paste the code first\\n';return;}
 const r=await (await fetch('/agy/login/code',{method:'POST',headers:{'content-type':'application/json'},
  body:JSON.stringify({code:v})})).json();
 if(r.err){log.textContent+=r.err+'\\n';return;} code.value='';log.textContent+='sent: waiting for agy...\\n';};
status();
</script>`;

// Claude plan limits: read Prospero's own OAuth token and ask Anthropic.
function claudeToken() {
  const dirs = [
    process.env.PROSPERO_STATE && path.join(process.env.PROSPERO_STATE, "endpoints", "auth"),
    path.join(os.homedir(), ".local", "state", "prospero", "endpoints", "auth"),
    path.join(os.homedir(), "AppData", "Local", "prospero", "endpoints", "auth"),
    path.join(os.homedir(), ".prospero", "endpoints", "auth"),
  ].filter(Boolean);
  for (const dir of dirs) {
    let names = [];
    try { names = fs.readdirSync(dir).filter(n => n.startsWith("claude-") && n.endsWith(".json")); } catch { continue; }
    for (const n of names) {
      try { const t = JSON.parse(fs.readFileSync(path.join(dir, n), "utf8")); if (t.access_token) return t.access_token; } catch {}
    }
  }
  return "";
}

function usageFile() {
  const state = process.env.PROSPERO_STATE ||
    path.join(os.homedir(), ".local", "state", "prospero");
  return path.join(state, "usage", "claude.json");
}
function writeUsage(file, u) {
  try {
    const f = path.join(path.dirname(usageFile()), file);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify(u));
  } catch {}
}
function writeClaudeUsage(u) { writeUsage("claude.json", u); }
// Antigravity's own quota: retrieveUserQuota on the Cloud Code host, with a
// token taken from Windows Credential Manager (agy refreshes it there).
const CRED_PS = String.raw`Add-Type @"
using System;using System.Runtime.InteropServices;
public class C{[DllImport("advapi32",SetLastError=true,CharSet=CharSet.Unicode)] public static extern bool CredRead(string t,uint y,uint f,out IntPtr p);
[DllImport("advapi32")] public static extern void CredFree(IntPtr p);
[StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] public struct R{public uint F;public uint T;public IntPtr Target;public IntPtr Comment;public long W;public uint N;public IntPtr Blob;public uint P;public uint A;public IntPtr U;public IntPtr Pass;}}
"@
$p=[IntPtr]::Zero
if([C]::CredRead("gemini:antigravity",1,0,[ref]$p)){
  $c=[Runtime.InteropServices.Marshal]::PtrToStructure($p,[type][C+R])
  $b=New-Object byte[] $c.N
  [Runtime.InteropServices.Marshal]::Copy($c.Blob,$b,0,$c.N)
  [Console]::Out.Write([Text.Encoding]::UTF8.GetString($b))
  [C]::CredFree($p)
}`;

function agyToken() {
  try {
    const f = path.join(os.tmpdir(), "prospero-agy-cred.ps1");
    fs.writeFileSync(f, CRED_PS);
    const out = execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", f], { encoding: "utf8", timeout: 15000 });
    const j = JSON.parse(out);
    if (j?.token?.access_token) return j.token.access_token;
  } catch {}
  try {
    const j = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".gemini", "jetski-standalone-oauth-token"), "utf8"));
    return j?.token?.access_token || "";
  } catch { return ""; }
}

let gProject = "", gCache = { at: 0, data: null, err: "" };
async function googleUsage() {
  if (gCache.data && Date.now() - gCache.at < 60_000) return gCache;
  const token = agyToken();
  if (!token) return (gCache = { at: Date.now(), data: null, err: "no agy sign-in found" });
  const H = { authorization: "Bearer " + token, "content-type": "application/json", "user-agent": "antigravity/1.5.18" };
  const host = process.env.AGY_QUOTA_HOST || "https://daily-cloudcode-pa.googleapis.com";
  const post = async (ep, body) => {
    const r = await fetch(host + "/v1internal:" + ep, { method: "POST", headers: H, body: JSON.stringify(body) });
    if (!r.ok) throw new Error(ep + " HTTP " + r.status);
    return r.json();
  };
  try {
    if (!gProject) {
      const lca = await post("loadCodeAssist", { metadata: { ideType: "ANTIGRAVITY", pluginType: "GEMINI" } });
      gProject = lca.cloudaicompanionProject || "aicode-consumers";
    }
    const q = await post("retrieveUserQuota", { project: gProject });
    const buckets = (q.buckets || []).filter(b => typeof b.remainingFraction === "number");
    const byModel = new Map();
    for (const b of buckets) {
      const id = b.modelId || "";
      const prev = byModel.get(id);
      if (!prev || b.remainingFraction < prev.remainingFraction) byModel.set(id, b);
    }
    const list = [...byModel.values()]
      .map(b => ({
        model: b.modelId || "",
        pct: Math.round((1 - b.remainingFraction) * 1000) / 10,
        reset: b.resetTime || "",
      }))
      .sort((a, b) => b.pct - a.pct);
    const worst = list[0] || null;
    const out = { at: Date.now(), err: "", tier: gProject, data: worst ? {
      pct: worst.pct,
      reset: worst.reset,
      model: worst.model,
      buckets: buckets.length,
      models: list,
    } : null };
    if (!out.data) out.err = "no quota buckets";
    gCache = out;
    writeUsage("google.json", out);
    return out;
  } catch (e) {
    return (gCache = { at: Date.now(), data: null, err: String(e.message || e) });
  }
}

let claudeCache = { at: 0, data: null, err: "" };
async function claudeUsage() {
  if (claudeCache.data && Date.now() - claudeCache.at < 60_000) return claudeCache;
  const token = claudeToken();
  if (!token) return (claudeCache = { at: Date.now(), data: null, err: "no Claude sign-in found in Prospero's state" });
  try {
    const r = await fetch("https://api.anthropic.com/api/oauth/usage", { headers: {
      authorization: "Bearer " + token, accept: "application/json",
      "anthropic-beta": "oauth-2025-04-20", "user-agent": "claude-code/2.1.0",
    }});
    if (!r.ok) throw new Error("HTTP " + r.status);
    const j = await r.json();
    const win = k => j[k] ? { pct: j[k].utilization, resets: j[k].resets_at } : null;
    const out = { at: Date.now(), err: "", data: {
      five_hour: win("five_hour"), seven_day: win("seven_day"),
      opus: win("seven_day_opus"), sonnet: win("seven_day_sonnet"),
    }};
    claudeCache = out;
    writeClaudeUsage(out);
    return out;
  } catch (e) {
    return (claudeCache = { at: Date.now(), data: null, err: String(e.message || e) });
  }
}

function claudeHtml(u) {
  const bar = w => {
    if (!w) return "";
    const pct = Math.max(0, Math.min(100, Number(w.pct) || 0));
    const reset = w.resets ? new Date(w.resets).toLocaleString() : "";
    return `<div class=l><div class=h><b>${pct.toFixed(0)}% used</b> <span>resets ${reset}</span></div>` +
      `<div class=b><i style="width:${pct}%"></i></div></div>`;
  };
  const body = u.data
    ? `<h2>5-hour limit</h2>${bar(u.data.five_hour)}<h2>Weekly \u00b7 all models</h2>${bar(u.data.seven_day)}` +
      (u.data.opus ? `<h2>Weekly \u00b7 Opus</h2>${bar(u.data.opus)}` : "") +
      (u.data.sonnet ? `<h2>Weekly \u00b7 Sonnet</h2>${bar(u.data.sonnet)}` : "")
    : `<p class=e>${u.err}</p>`;
  return `<!doctype html><meta charset=utf-8><title>Claude usage</title>
<style>body{font:15px/1.5 system-ui;background:#181a1f;color:#dfe3ea;max-width:620px;margin:40px auto;padding:0 16px}
h2{font-size:15px;margin:22px 0 6px}.h{display:flex;justify-content:space-between;font-size:14px;color:#aeb6c4;margin-bottom:6px}
.b{height:6px;background:#2a2f3a;border-radius:3px;overflow:hidden}.b i{display:block;height:100%;background:#4c8dff}
.e{color:#ff9d9d}</style><h1>Claude usage</h1>${body}
<p style="color:#7b8494;font-size:13px">Refreshed ${new Date(u.at).toLocaleTimeString()}. Reload for a newer read.</p>`;
}

let modelCache = { at: 0, list: null };
async function listModels() {
  if (modelCache.list && Date.now() - modelCache.at < 10 * 60_000) return modelCache.list;
  try {
    const s = sessionFor(process.env.ACP_BRIDGE_CWD || os.homedir(), "__models__", null);
    await s.init();
    const list = (s.modelList || []).map(m => ({ id: m.modelId, name: m.name,
      max_input_tokens: 1048576, max_tokens: 65536 }));
    if (list.length) modelCache = { at: Date.now(), list };
    return list;
  } catch { return modelCache.list || []; }
}

const server = http.createServer(async (req, res) => {
  if (req.method === "GET" && req.url.endsWith("/login")) {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    return res.end(LOGIN_PAGE);
  }
  if (req.method === "GET" && (req.url === "/claude/usage" || req.url === "/v1/claude/usage")) {
    const u = await claudeUsage();
    res.writeHead(u.data ? 200 : 502, { "content-type": "application/json" });
    return res.end(JSON.stringify(u));
  }
  if (req.method === "GET" && req.url.endsWith("/claude")) {
    const u = await claudeUsage();
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    return res.end(claudeHtml(u));
  }
  if (req.method === "GET" && req.url.endsWith("/google/usage")) {
    const u = await googleUsage();
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify(u));
  }
  if (req.method === "GET" && (req.url === "/stats" || req.url === "/v1/stats")) {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify(stats));
  }
  if (req.method === "GET" && req.url.endsWith("/usage")) {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    return res.end(statsHtml());
  }
  if (req.method === "GET" && req.url === "/agy/status") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify(agyInfo()));
  }
  if (req.method === "POST" && req.url === "/agy/login") {
    const info = agyInfo();
    if (!info.exists) { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ err: "agy not found at " + AGY })); }
    startLogin();
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ started: true }));
  }
  if (req.method === "POST" && req.url === "/agy/login/code") {
    let body = "";
    req.on("data", d => body += d);
    req.on("end", () => {
      let code = "";
      try { code = String(JSON.parse(body).code || "").trim(); } catch { code = String(body).trim(); }
      res.writeHead(200, { "content-type": "application/json" });
      if (!code) {
        return res.end(JSON.stringify({ err: "paste the code, or the URL you landed on" }));
      }
      if (!login.proc || !login.proc.stdin || !login.proc.stdin.writable) {
        return res.end(JSON.stringify({ err: "no sign-in in progress: press Sign in with Google first" }));
      }
      login.proc.stdin.write(code + "\n");
      res.end(JSON.stringify({ ok: true }));
    });
    return;
  }
  if (req.method === "GET" && req.url.startsWith("/agy/login/log")) {
    const i = Number(new URL(req.url, "http://x").searchParams.get("i") || 0);
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ i: login.log.length, lines: login.log.slice(i), done: login.done, code: login.code }));
  }
  if (req.method === "GET" && req.url.startsWith("/v1/models")) {
    let list = await listModels();
    if (!list.length) list = ["gemini-4-neon-high"].map(id => ({ id }));
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ object: "list", data: list.map(m => ({ id: m.id, object: "model", owned_by: "antigravity-acp",
      max_input_tokens: m.max_input_tokens, max_tokens: m.max_tokens })) }));
  }
  if (req.method !== "POST" || !req.url.startsWith("/v1/chat/completions")) {
    res.writeHead(404); return res.end();
  }
  let body = "";
  req.on("data", d => body += d);
  req.on("end", async () => {
    let payload;
    try { payload = JSON.parse(body); } catch { res.writeHead(400); return res.end("bad json"); }
    const cwd = req.headers["x-prospero-cwd"] || process.env.ACP_BRIDGE_CWD || process.cwd();
    const key = req.headers["x-prospero-session"] || "default";
    const text = lastUser(payload.messages || []);
    const stream = payload.stream !== false;
    const model = payload.model || MODEL;
    res.writeHead(200, {
      "content-type": stream ? "text/event-stream" : "application/json",
      "cache-control": "no-cache", connection: "keep-alive",
    });
    const ctx = { id: "acp-" + Date.now(), created: Math.floor(Date.now() / 1000), model, used: 0, size: 0, started: Date.now() };
    if (stream) { sse(res, ctx, { role: "assistant" }); res.flushHeaders?.(); }
    let said = "", thought = "";
    const toolStarts = new Map();
    let toolSeq = 0;
    const ping = stream ? setInterval(() => {
      if (!res.writableEnded) try { res.write(": ping\n\n"); } catch {}
    }, 15_000) : null;
    ping?.unref?.();
    let sess = null;
    const onClose = () => {
      if (!res.writableEnded && sess?.sid) {
        try { sess.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: sess.sid } }); } catch {}
      }
    };
    res.on("close", onClose);
    try {
      sess = sessionFor(cwd, key, model);
      const result = await sess.prompt(text, m => {
        const u = m.params?.update || {};
        if (u.sessionUpdate === "agent_thought_chunk" && u.content?.type === "text") {
          thought += u.content.text;
          if (stream) sse(res, ctx, { reasoning_content: u.content.text });
        } else if (u.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") {
          said += u.content.text;
          if (stream) sse(res, ctx, { content: u.content.text });
        } else if (u.sessionUpdate === "usage_update") {
          ctx.used = u.used || ctx.used;
          ctx.size = u.size || ctx.size;
        } else if (u.sessionUpdate === "tool_call") {
          const cid = "acp-" + (u.toolCallId || ++toolSeq);
          const mapped = mapAcpTool(u);
          toolStarts.set(cid, Date.now());
          console.log(`[acp] tool ${u.title || u.kind || "call"} ${u.status || ""}`);
          if (stream) sse(res, ctx, {}, null, null, {
            acp_tool: { phase: "start", call: cid, name: mapped.name, args: mapped.args },
          });
        } else if (u.sessionUpdate === "tool_call_update") {
          const cid = "acp-" + (u.toolCallId || toolSeq);
          const out = acpToolOutput(u);
          if (u.status === "completed" || u.status === "failed" || u.status === "cancelled") {
            const started = toolStarts.get(cid);
            toolStarts.delete(cid);
            const ms = started ? Math.max(0, Date.now() - started) : 0;
            const status = u.status === "failed" ? "error" : u.status === "cancelled" ? "cancelled" : "ok";
            const acp_tool = { phase: "end", call: cid, status, text: out.text, ms };
            if (out.exit !== undefined) acp_tool.exit = out.exit;
            if (stream) sse(res, ctx, {}, null, null, { acp_tool });
          } else if (out.text && stream) {
            sse(res, ctx, {}, null, null, {
              acp_tool: { phase: "out", call: cid, text: out.text, bytes: out.bytes },
            });
          }
        } else if (u.sessionUpdate === "plan" && Array.isArray(u.entries) && u.entries.length) {
          const lines = u.entries.map(e => `[${e.status || "pending"}] ${e.content || ""}`).join("\n");
          if (stream) sse(res, ctx, { reasoning_content: `\n${lines}\n` });
        }
      });
      const ru = result?.usage || {};
      const ms = Date.now() - ctx.started;
      const usage = {
        prompt_tokens: ru.inputTokens || 0,
        completion_tokens: ru.outputTokens || 0,
        total_tokens: (ru.inputTokens || 0) + (ru.outputTokens || 0),
        prompt_tokens_details: { cached_tokens: ru.cachedReadTokens || ru.cachedTokens || 0 },
        completion_tokens_details: { reasoning_tokens: ru.thinkingTokens || 0 },
        context_window: ctx.size || 0,
        context_used: ctx.used || 0,
      };
      noteStats(model, usage, ms);
      if (stream) {
        const why = result?.stopReason;
        const fin = why === "max_tokens" || why === "max_output_tokens" ? "length"
                  : why === "refusal" ? "content_filter" : "stop";
        sse(res, ctx, {}, fin, usage);
        res.write("data: [DONE]\n\n"); res.end();
      } else {
        const msg = { role: "assistant", content: said };
        if (thought) msg.reasoning_content = thought;
        res.end(JSON.stringify({
          id: ctx.id, object: "chat.completion", created: ctx.created, model,
          choices: [{ index: 0, message: msg, finish_reason: "stop" }], usage,
        }));
      }
    } catch (e) {
      if (stream) { sse(res, ctx, { content: `\n[acp error] ${e.message}` }, "stop"); res.write("data: [DONE]\n\n"); res.end(); }
      else { res.writeHead(500); res.end(JSON.stringify({ error: String(e) })); }
    } finally {
      if (ping) clearInterval(ping);
      res.off("close", onClose);
    }
  });
});

server.requestTimeout = 0;
server.headersTimeout = 0;
server.keepAliveTimeout = 0;
server.listen(PORT, "127.0.0.1", () => {
  console.log(`acp bridge on http://127.0.0.1:${PORT}/v1  agy=${AGY}`);
  claudeUsage().catch(() => {});
  googleUsage().catch(() => {});
  setInterval(() => claudeUsage().catch(() => {}), 120_000).unref();
  setInterval(() => googleUsage().catch(() => {}), 120_000).unref();
});
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { for (const s of sessions.values()) s.kill(); process.exit(0); });

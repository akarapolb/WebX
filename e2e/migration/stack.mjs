// The services a migration rehearsal starts, stops and starts again with other settings: Strapi, webx-control, Studio, and
// WordPress through docker-compose.wordpress.yml (CI only), plus the public-site builds it compares. Used by rehearse.mjs.
//
// Each service writes its output to <work>/logs/<name>.log (appended, with a line saying which start it is and which switches it
// had), so a failed phase can show the end of the right log. Nothing here reads or writes a developer's own data: Strapi gets its
// own SQLite file under strapi-cms/.tmp, Studio its own .next directory, webx-control its own file under the work directory.
import { spawn, spawnSync } from "node:child_process";
import { closeSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const WIN = process.platform === "win32";
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Ends a process and everything it started (next dev and strapi develop start workers of their own). */
export async function killTree(p) {
  if (!p || p.exitCode !== null || p.signalCode !== null) return;
  if (WIN) spawnSync("taskkill", ["/pid", String(p.pid), "/T", "/F"], { stdio: "ignore" });
  else {
    try { process.kill(-p.pid, "SIGTERM"); } catch { try { p.kill("SIGTERM"); } catch {} }
  }
  const ended = await Promise.race([p.done.then(() => true), sleep(20_000).then(() => false)]);
  if (!ended && !WIN) { try { process.kill(-p.pid, "SIGKILL"); } catch {} await Promise.race([p.done, sleep(5_000)]); }
}

const running = new Set();
let cleaning = false;
async function cleanupAll() {
  if (cleaning) return;
  cleaning = true;
  await Promise.all([...running].map((s) => s.stop().catch(() => {})));
}
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { cleanupAll().finally(() => process.exit(130)); });
export { cleanupAll };

/** What a switch list looks like in a log line: names only for secrets. */
export function describeEnv(env, secretNames = /TOKEN|SECRET|KEY|PASSWORD/) {
  return Object.entries(env).filter(([, v]) => v !== undefined).map(([k, v]) => (secretNames.test(k) ? `${k}=…` : `${k}=${v}`)).join(" ") || "(none)";
}

export class Service {
  /**
   * @param {string} name
   * @param {{ cmd: string, args: string[], cwd: string, baseEnv: Record<string,string>, ready: () => Promise<boolean>,
   *           logDir: string, readyTimeoutMs?: number, detached?: boolean }} o
   */
  constructor(name, o) {
    Object.assign(this, o);
    this.name = name;
    this.starts = 0;
    this.switches = {};
    this.log = join(o.logDir, `${name}.log`);
  }

  /** Starts it with these switches on top of its base settings (each start names all its switches; nothing carries over). */
  async start(switches = {}) {
    if (this.proc) throw new Error(`${this.name} is already running`);
    this.switches = Object.fromEntries(Object.entries(switches).filter(([, v]) => v !== undefined && v !== null && v !== ""));
    this.starts++;
    mkdirSync(dirname(this.log), { recursive: true });
    const fd = openSync(this.log, "a");
    writeSync(fd, `\n===== ${new Date().toISOString()} start #${this.starts} of ${this.name}: ${describeEnv(this.switches)}\n`);
    const env = { ...process.env, ...this.baseEnv, ...this.switches };
    // a switch absent from this start must not come from the parent's environment either
    for (const k of this.cleared ?? []) if (!(k in this.switches) && !(k in this.baseEnv)) delete env[k];
    const p = spawn(this.cmd, this.args, { cwd: this.cwd, env, stdio: ["ignore", fd, fd], detached: !WIN, windowsHide: true });
    closeSync(fd);
    p.done = new Promise((ok) => p.on("exit", ok));
    this.proc = p;
    running.add(this);
    const t0 = Date.now();
    const limit = this.readyTimeoutMs ?? 300_000;
    for (;;) {
      if (p.exitCode !== null || p.signalCode !== null) {
        this.proc = null;
        running.delete(this);
        throw new Error(`${this.name} ended while starting (exit ${p.exitCode ?? p.signalCode}); the end of its log:\n${this.tail(40)}`);
      }
      try { if (await this.ready()) break; } catch {}
      if (Date.now() - t0 > limit) {
        await this.stop();
        throw new Error(`${this.name} did not become ready in ${Math.round(limit / 1000)} s; the end of its log:\n${this.tail(40)}`);
      }
      await sleep(1_000);
    }
    return Math.round((Date.now() - t0) / 1000);
  }

  async stop() {
    const p = this.proc;
    this.proc = null;
    running.delete(this);
    if (p) await killTree(p);
  }

  /** Stops it and starts it again with these switches (the whole set, as start does). */
  async restart(switches) {
    await this.stop();
    return this.start(switches);
  }

  tail(n = 30) {
    try { return readFileSync(this.log, "utf8").split(/\r?\n/).slice(-n).join("\n"); } catch { return "(no log)"; }
  }
}

export async function answers(url, ok = (s) => s < 500) {
  const r = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
  await r.arrayBuffer().catch(() => {});
  return ok(r.status);
}

/** Runs a command to its end, its output kept (and written to a log). Returns { code, out }. */
export function run(cmd, args, { cwd = ROOT, env = {}, log, timeoutMs = 30 * 60_000, input } = {}) {
  return new Promise((done) => {
    const p = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"], windowsHide: true, shell: WIN && /^(npm|npx|docker)$/.test(cmd) });
    if (input !== undefined) { p.stdin.write(input); p.stdin.end(); }
    let out = "";
    const keep = (b) => { out += b.toString(); };
    p.stdout.on("data", keep);
    p.stderr.on("data", keep);
    const timer = setTimeout(() => { out += `\n[timed out after ${Math.round(timeoutMs / 1000)} s]`; killTree(Object.assign(p, { done: new Promise((r) => p.on("exit", r)) })); }, timeoutMs);
    p.on("exit", (code) => {
      clearTimeout(timer);
      if (log) {
        mkdirSync(dirname(log), { recursive: true });
        const fd = openSync(log, "a");
        writeSync(fd, `\n===== ${new Date().toISOString()} ${cmd} ${args.join(" ")} (exit ${code})\n${out}`);
        closeSync(fd);
      }
      done({ code: code ?? 1, out });
    });
  });
}

/** WordPress, through docker-compose.wordpress.yml: `up -d wordpress` with the switches in the environment compose reads, which
 *  recreates the container when they changed (its database and files are volumes, so they stay). */
export class WordPress {
  constructor({ url, logDir, baseEnv }) {
    this.url = url.replace(/\/$/, "");
    this.logDir = logDir;
    this.baseEnv = baseEnv;
    this.switches = {};
    this.starts = 0;
  }
  async start(switches = {}) {
    this.switches = Object.fromEntries(Object.entries(switches).filter(([, v]) => v !== undefined && v !== null && v !== ""));
    this.starts++;
    const env = { ...this.baseEnv };
    // compose substitutes ${NAME:-} from the environment: every switch is given, empty when off
    for (const k of ["WEBX_CONTROL_URL", "WEBX_CONTROL_ENGINE_TOKEN", "WEBX_CONTROL_OWNS", "WEBX_SERVICE_ACCOUNTS"]) env[k] = this.switches[k] ?? "";
    const t0 = Date.now();
    const r = await run("docker", ["compose", "-f", "docker-compose.wordpress.yml", "up", "-d", "--no-build", "wordpress"], { env, log: join(this.logDir, "wordpress.log") });
    if (r.code !== 0) throw new Error(`docker compose up wordpress failed:\n${r.out.slice(-2000)}`);
    for (let i = 0; i < 120; i++) {
      try { if (await answers(this.url + "/", (s) => s === 200)) return Math.round((Date.now() - t0) / 1000); } catch {}
      await sleep(1_000);
    }
    throw new Error("WordPress did not answer after it was started again");
  }
  restart(switches) { return this.start(switches); }
  async stop() {}
}

/** Builds the public site with these settings and keeps the export in <work>/builds/<label>. */
export async function buildSite(label, { work, env, checkExport = true }) {
  const site = join(ROOT, "public-site");
  const dist = `.next-rehearsal-${label}`;
  // a build of its own directory starts with no fetch cache (Next keeps it in <dist>/cache), so each reads the engines afresh
  rmSync(join(site, dist), { recursive: true, force: true });
  // a switch the build is not given must not come from the environment it runs in either
  const e = { WEBX_CONTROL_URL: "", WEBX_CONTROL_HOLDS: "", PUBLIC_CONTROL_URL: "", ...env, NEXT_DIST_DIR: dist, NEXT_TELEMETRY_DISABLED: "1" };
  const log = join(work, "logs", `build-${label}.log`);
  const t0 = Date.now();
  // A process that dies of the machine rather than of the site (Windows' fail-fast abort 0xC0000409, which a short-of-memory
  // worker ends with; V8 out of heap) is run once more, and the build says so; any other failure stands.
  const crashed = (x) => [3221226505, -1073740791, 134].includes(x.code) || /exited with code: (3221226505|-1073740791|134)\b|JavaScript heap out of memory/.test(x.out);
  let r, retried = "";
  for (let attempt = 1; ; attempt++) {
    if (checkExport) r = await run("npm", ["run", "build"], { cwd: site, env: e, log });
    else {
      r = await run("npm", ["exec", "--", "next", "build"], { cwd: site, env: e, log });
      if (r.code === 0) r = await run(process.execPath, [join(site, "scripts", "set-html-lang.mjs")], { cwd: site, env: e, log });
    }
    if (r.code === 0 || attempt > 1 || !crashed(r)) break;
    retried = `run once more: the first try's process crashed (exit ${r.code}), see build-${label}.log`;
    rmSync(join(site, dist), { recursive: true, force: true });
  }
  if (r.code !== 0) throw new Error(`the ${label} build failed${retried ? " twice" : ""}; the end of its log:\n${r.out.split(/\r?\n/).slice(-40).join("\n")}`);
  const out = join(work, "builds", label);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(dirname(out), { recursive: true });
  // with output "export", NEXT_DIST_DIR holds the export alone: what is deployed
  cpSync(join(site, dist), out, { recursive: true });
  rmSync(join(site, dist), { recursive: true, force: true });
  return { dir: out, seconds: Math.round((Date.now() - t0) / 1000), retried };
}

/** build-diff.mjs between two kept builds: { same: boolean, summary: string }. */
export async function diffBuilds(a, b, work, label) {
  const r = await run(process.execPath, [join(ROOT, "rust-engine", "tools", "build-diff.mjs"), a, b], { log: join(work, "logs", `build-diff-${label}.log`) });
  const line = r.out.split(/\r?\n/).find((l) => l.startsWith("[build-diff]")) ?? r.out.slice(0, 300);
  return { same: r.code === 0, summary: line.replace(/^\[build-diff\]\s*/, ""), out: r.out };
}

export function exists(p) { return existsSync(p); }

/** Next rewrites a project's tsconfig.json and next-env.d.ts when it builds or serves into a directory of its own (NEXT_DIST_DIR):
 *  these files are kept as they are now and put back when the rehearsal ends, so a developer's checkout is left as it was. */
export function keepFiles(paths) {
  const kept = paths.map((p) => [p, existsSync(p) ? readFileSync(p) : null]);
  return () => {
    for (const [p, was] of kept) {
      try {
        if (was === null) rmSync(p, { force: true });
        else if (!existsSync(p) || !readFileSync(p).equals(was)) writeFileSync(p, was);
      } catch {}
    }
  };
}

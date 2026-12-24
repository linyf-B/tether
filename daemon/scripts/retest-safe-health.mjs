const ports = [47824, 47825, 47826, 47827, 47828, 47829, 47830];
const out = [];
for (const port of ports) {
  const t0 = Date.now();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(800) });
    const body = await res.json();
    out.push({
      port,
      ms: Date.now() - t0,
      ok: Boolean(body.ok),
      workspaces: (body.workspaces || []).map((w) => String(w).split(/[/\\]/).pop()),
    });
  } catch (err) {
    out.push({ port, ms: Date.now() - t0, error: err.name || err.message });
  }
}
console.log(JSON.stringify(out));

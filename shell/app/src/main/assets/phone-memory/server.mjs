// phone-memory — a small read/write memory store over notes.jsonl.
//
//   GET    /                     -> index.html (list + filter + add/edit/delete)
//   GET    /api/notes[?q=word]   -> { total, count, query, notes:[{id,ts,text}] }
//   POST   /api/notes {text}     -> append one memory
//   PUT    /api/notes?id=ID {text} -> replace one memory's text (ts kept)
//   DELETE /api/notes?id=ID      -> remove one memory
//
// Binds 127.0.0.1:8899 only. Run with the bundled Android node binary
// (/data/app/<pkg>/lib/arm64/libnode.so) via ./start.sh.

import { createServer } from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = dirname(fileURLToPath(import.meta.url));
const HOST = '127.0.0.1';
const PORT = Number(process.env.PHONE_MEMORY_PORT || 8899);
const NOTES = process.env.PHONE_MEMORY_NOTES || join(DIR, 'notes.jsonl');
const INDEX = join(DIR, 'index.html');

function rawLines() {
  let raw = '';
  try {
    raw = readFileSync(NOTES, 'utf8');
  } catch {
    return [];
  }
  return raw.split(/\r?\n/).filter((line) => line.trim() !== '');
}

function parseNote(line) {
  try {
    const n = JSON.parse(line);
    if (n && typeof n.text === 'string') {
      return { id: String(n.id ?? ''), ts: String(n.ts ?? ''), text: n.text };
    }
  } catch {
    // one corrupt line must not take down the whole view
  }
  return null;
}

function loadNotes() {
  return rawLines().map(parseNote).filter(Boolean).reverse(); // newest first
}

function saveLines(lines) {
  writeFileSync(NOTES, lines.length ? lines.join('\n') + '\n' : '', 'utf8');
}

function newId() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `m${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${process.pid}-${Math.floor(Math.random() * 100000)}`;
}

function send(res, status, body, type = 'application/json; charset=utf-8') {
  const data = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': type,
    'content-length': Buffer.byteLength(data),
    'cache-control': 'no-store',
  });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 64 * 1024) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function noteById(id) {
  const lines = rawLines();
  for (let i = 0; i < lines.length; i++) {
    const n = parseNote(lines[i]);
    if (n && n.id === id) return { lines, index: i, note: n };
  }
  return null;
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
    const path = url.pathname;
    const method = req.method || 'GET';

    if (path === '/api/notes' && method === 'GET') {
      const q = (url.searchParams.get('q') || '').trim();
      const all = loadNotes();
      const notes = q
        ? all.filter((n) => n.text.toLowerCase().includes(q.toLowerCase()))
        : all;
      send(res, 200, { query: q, count: notes.length, total: all.length, notes });
      return;
    }

    if (path === '/api/notes' && method === 'POST') {
      let body;
      try { body = JSON.parse(await readBody(req)); } catch { send(res, 400, { error: 'invalid json' }); return; }
      const text = String(body.text ?? '').trim();
      if (!text) { send(res, 400, { error: 'text is required' }); return; }
      const note = { id: newId(), ts: new Date().toISOString().replace(/\.\d+Z$/, 'Z'), text };
      const lines = rawLines();
      lines.push(JSON.stringify(note));
      saveLines(lines);
      send(res, 201, { ok: true, note });
      return;
    }

    if (path === '/api/notes' && (method === 'PUT' || method === 'DELETE')) {
      const id = (url.searchParams.get('id') || '').trim();
      const hit = id ? noteById(id) : null;
      if (!hit) { send(res, 404, { error: 'no note with that id' }); return; }
      if (method === 'DELETE') {
        hit.lines.splice(hit.index, 1);
        saveLines(hit.lines);
        send(res, 200, { ok: true, deleted: id });
        return;
      }
      let body;
      try { body = JSON.parse(await readBody(req)); } catch { send(res, 400, { error: 'invalid json' }); return; }
      const text = String(body.text ?? '').trim();
      if (!text) { send(res, 400, { error: 'text is required' }); return; }
      const note = { id, ts: hit.note.ts, text };
      hit.lines[hit.index] = JSON.stringify(note);
      saveLines(hit.lines);
      send(res, 200, { ok: true, note });
      return;
    }

    if (path === '/' || path === '/index.html') {
      let html;
      try {
        html = readFileSync(INDEX, 'utf8');
      } catch {
        send(res, 500, 'index.html missing next to server.mjs', 'text/plain; charset=utf-8');
        return;
      }
      send(res, 200, html, 'text/html; charset=utf-8');
      return;
    }

    send(res, 404, { error: 'not found' });
  } catch (err) {
    send(res, 500, { error: String(err && err.message ? err.message : err) });
  }
});

server.on('error', (err) => {
  console.error(`[phone-memory] server error: ${err.code || ''} ${err.message}`);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`[phone-memory] listening on http://${HOST}:${PORT}`);
  console.log(`[phone-memory] notes file: ${NOTES}`);
});

// lib/git.js — read-only git client built on AntiGem.fs.
// Reads loose objects, refs, index (v2-v4), trees, commits, status and blobs.

import { parseGitignore, IgnoreChain } from './ignore.js';

const td = new TextDecoder('utf-8');
const tdStrict = new TextDecoder('utf-8', { fatal: true });
const te = new TextEncoder();

const MAX_BLOB_TEXT = 2 * 1024 * 1024;
const MAX_HASH_SIZE = 8 * 1024 * 1024;
const MAX_SCAN_FILES = 20000;

export class GitError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'GitError';
    this.code = code;
  }
}

export function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function bytesToHex(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += bytes[i].toString(16).padStart(2, '0');
  return s;
}

export function decodeBlob(bytes) {
  const n = Math.min(bytes.length, 8000);
  for (let i = 0; i < n; i++) if (bytes[i] === 0) return { binary: true, size: bytes.length };
  try {
    return { text: tdStrict.decode(bytes), size: bytes.length };
  } catch {
    return { binary: true, size: bytes.length };
  }
}

async function inflateZlib(bytes) {
  if (typeof DecompressionStream === 'undefined') {
    throw new GitError('inflate', 'WebView này thiếu DecompressionStream');
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function deflateZlib(bytes) {
  if (typeof CompressionStream === 'undefined') {
    throw new GitError('deflate', 'WebView này thiếu CompressionStream');
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function concatBytes(arrays) {
  let len = 0;
  for (const a of arrays) len += a.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function u32(n) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0);
  return b;
}

async function sha1Bytes(bytes) {
  if (!(typeof crypto !== 'undefined' && crypto.subtle)) {
    throw new GitError('no-crypto', 'Thiếu WebCrypto để tính hash');
  }
  const digest = await crypto.subtle.digest('SHA-1', bytes);
  return bytesToHex(new Uint8Array(digest));
}

function byteCompare(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

// Git sorts tree entries bytewise; a directory compares as "name/".
function treeCompare(a, b) {
  const ab = te.encode(a.name);
  const bb = te.encode(b.name);
  const n = Math.min(ab.length, bb.length);
  for (let i = 0; i < n; i++) if (ab[i] !== bb[i]) return ab[i] - bb[i];
  const ca = ab.length > n ? ab[n] : (a.isTree ? 47 : 0);
  const cb = bb.length > n ? bb[n] : (b.isTree ? 47 : 0);
  return ca - cb;
}

function timezoneOffset(d) {
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  return sign + String(Math.floor(abs / 60)).padStart(2, '0') + String(abs % 60).padStart(2, '0');
}


function parsePerson(s) {
  const m = /^(.*?)\s*<([^>]*)>\s*(\d+)?\s*([+-]\d{4})?$/.exec(s);
  if (!m) return { name: s.trim(), email: '', ts: 0, tz: '' };
  return {
    name: (m[1] || '').trim(),
    email: m[2] || '',
    ts: m[3] ? Number(m[3]) : 0,
    tz: m[4] || '',
  };
}

export class Git {
  constructor(fs, repoPath) {
    this.fs = fs;
    this.repo = String(repoPath).replace(/\/+$/, '');
    this.gitDir = null;
    this.head = { ref: null, sha: null, detached: false };
    this._objects = new Map();
    this._trees = new Map();
    this._commits = new Map();
    this._packedRefs = null;
  }

  async init() {
    const dotgit = this.repo + '/.git';
    const st = await this.fs.stat(dotgit);
    if (!st) throw new GitError('not-a-repo', 'Không thấy .git trong ' + this.repo);

    if (st.type === 'dir') {
      this.gitDir = dotgit;
    } else {
      const txt = await this.fs.read(dotgit);
      const m = /^gitdir:\s*(.+)$/m.exec(txt);
      if (!m) throw new GitError('not-a-repo', '.git không hợp lệ');
      let gd = m[1].trim();
      if (!gd.startsWith('/')) {
        const parts = this.repo.split('/');
        for (const p of gd.split('/')) {
          if (p === '..') parts.pop();
          else if (p !== '.' && p !== '') parts.push(p);
        }
        gd = parts.join('/');
      }
      this.gitDir = gd;
    }

    this.head = await this.readHead();
    return this;
  }

  async readHead() {
    const raw = (await this.fs.read(this.gitDir + '/HEAD')).trim();
    if (raw.startsWith('ref: ')) {
      const ref = raw.slice(5).trim();
      const sha = await this.resolveRef(ref);
      return { ref, sha: sha || null, detached: false };
    }
    return { ref: null, sha: raw || null, detached: true };
  }

  async resolveRef(ref) {
    try {
      const sha = (await this.fs.read(this.gitDir + '/' + ref)).trim();
      if (sha) return sha;
    } catch (e) {
      if (e.name !== 'NotFoundError') throw e;
    }
    const packed = await this.packedRefs();
    return packed.get(ref) || null;
  }

  async packedRefs() {
    if (this._packedRefs) return this._packedRefs;
    const map = new Map();
    try {
      const txt = await this.fs.read(this.gitDir + '/packed-refs');
      for (const line of txt.split('\n')) {
        if (!line || line[0] === '#' || line[0] === '^') continue;
        const sp = line.indexOf(' ');
        if (sp < 0) continue;
        map.set(line.slice(sp + 1).trim(), line.slice(0, sp).trim());
      }
    } catch (e) {
      if (e.name !== 'NotFoundError') throw e;
    }
    this._packedRefs = map;
    return map;
  }

  async branches() {
    const out = new Map();
    for (const [ref, sha] of await this.packedRefs()) {
      if (ref.startsWith('refs/heads/')) out.set(ref.slice(11), sha);
    }
    const walk = async (dir, prefix) => {
      let entries = [];
      try {
        entries = await this.fs.list(dir);
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.type === 'dir') await walk(e.path, prefix + e.name + '/');
        else {
          const sha = (await this.fs.read(e.path).catch(() => '')).trim();
          if (sha) out.set(prefix + e.name, sha);
        }
      }
    };
    await walk(this.gitDir + '/refs/heads', '');
    return [...out].map(([name, sha]) => ({ name, sha })).sort((a, b) => a.name.localeCompare(b.name));
  }

  async readObject(sha) {
    const cached = this._objects.get(sha);
    if (cached) return cached;

    const path = this.gitDir + '/objects/' + sha.slice(0, 2) + '/' + sha.slice(2);
    let raw;
    try {
      raw = await inflateZlib(b64ToBytes(await this.fs.read(path, { encoding: 'base64' })));
    } catch (e) {
      if (e.name === 'NotFoundError') {
        throw new GitError('packed', 'Object ' + sha.slice(0, 7) + ' nằm trong packfile (repo đã được gc). App chỉ đọc loose objects.');
      }
      throw e;
    }

    const nul = raw.indexOf(0);
    if (nul < 0) throw new GitError('bad-object', 'Object hỏng: ' + sha);
    const header = td.decode(raw.subarray(0, nul));
    const sp = header.indexOf(' ');
    const obj = {
      type: header.slice(0, sp),
      size: Number(header.slice(sp + 1)),
      data: raw.subarray(nul + 1),
    };
    this._objects.set(sha, obj);
    return obj;
  }

  async commit(sha) {
    const cached = this._commits.get(sha);
    if (cached) return cached;
    const o = await this.readObject(sha);
    if (o.type !== 'commit') throw new GitError('bad-object', 'Không phải commit: ' + sha);

    const txt = td.decode(o.data);
    const sep = txt.indexOf('\n\n');
    const head = sep < 0 ? txt : txt.slice(0, sep);
    const message = sep < 0 ? '' : txt.slice(sep + 2);

    const c = { sha, tree: null, parents: [], author: null, committer: null, message, subject: '', body: message };
    for (const line of head.split('\n')) {
      if (line.startsWith(' ')) continue;
      const sp = line.indexOf(' ');
      const key = sp < 0 ? line : line.slice(0, sp);
      const val = sp < 0 ? '' : line.slice(sp + 1);
      if (key === 'tree') c.tree = val;
      else if (key === 'parent') c.parents.push(val);
      else if (key === 'author') c.author = parsePerson(val);
      else if (key === 'committer') c.committer = parsePerson(val);
    }
    c.subject = (message.split('\n')[0] || '').trim();
    c.body = message.split('\n').slice(1).join('\n').trim();
    this._commits.set(sha, c);
    return c;
  }

  async treeEntries(sha) {
    const cached = this._trees.get(sha);
    if (cached) return cached;
    const o = await this.readObject(sha);
    if (o.type !== 'tree') throw new GitError('bad-object', 'Không phải tree: ' + sha);

    const d = o.data;
    const out = [];
    let i = 0;
    while (i < d.length) {
      const sp = d.indexOf(32, i);
      if (sp < 0) break;
      const mode = td.decode(d.subarray(i, sp));
      const nul = d.indexOf(0, sp);
      if (nul < 0) break;
      const name = td.decode(d.subarray(sp + 1, nul));
      const hex = bytesToHex(d.subarray(nul + 1, nul + 21));
      out.push({ mode, name, sha: hex });
      i = nul + 21;
    }
    this._trees.set(sha, out);
    return out;
  }

  async flatTree(sha, prefix = '', out = new Map()) {
    const entries = await this.treeEntries(sha);
    for (const e of entries) {
      const p = prefix ? prefix + '/' + e.name : e.name;
      if (e.mode === '40000') {
        await this.flatTree(e.sha, p, out);
      } else {
        out.set(p, { sha: e.sha, mode: e.mode, type: e.mode === '160000' ? 'commit' : 'blob' });
      }
    }
    return out;
  }

  async readIndex() {
    let buf;
    try {
      buf = b64ToBytes(await this.fs.read(this.gitDir + '/index', { encoding: 'base64' }));
    } catch (e) {
      if (e.name === 'NotFoundError') return { version: 0, entries: new Map(), exts: [] };
      throw e;
    }
    if (buf.length < 12) return { version: 0, entries: new Map(), exts: [] };

    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    if (td.decode(buf.subarray(0, 4)) !== 'DIRC') throw new GitError('bad-index', 'File .git/index không hợp lệ');
    const version = dv.getUint32(4);
    const count = dv.getUint32(8);

    const entries = new Map();
    let off = 12;
    let prev = '';

    for (let n = 0; n < count && off + 62 <= buf.length; n++) {
      const base = off;
      const flags = dv.getUint16(base + 60);
      if (flags & 0x2000) {
        throw new GitError('unsupported-index', 'Index dùng extended flags (skip-worktree / intent-to-add), chưa hỗ trợ.');
      }
      const stage = (flags >> 12) & 3;
      let nameStart = base + 62;
      let name;

      if (version === 4) {
        let strip = 0;
        let b;
        do {
          b = buf[nameStart++];
          strip = (strip << 7) | (b & 0x7f);
        } while (b & 0x80);
        let end = nameStart;
        while (end < buf.length && buf[end] !== 0) end++;
        name = prev.slice(0, Math.max(0, prev.length - strip)) + td.decode(buf.subarray(nameStart, end));
        prev = name;
        off = end + 1;
      } else {
        let nameLen = flags & 0x0fff;
        if (nameLen === 0x0fff) {
          let end = nameStart;
          while (end < buf.length && buf[end] !== 0) end++;
          nameLen = end - nameStart;
        }
        name = td.decode(buf.subarray(nameStart, nameStart + nameLen));
        // 62 fixed bytes + name + NUL, padded to a multiple of 8.
        off += (62 + nameLen + 8) & ~7;
      }

      if (stage !== 0) continue;
      entries.set(name, {
        path: name,
        sha: bytesToHex(buf.subarray(base + 40, base + 60)),
        mode: dv.getUint32(base + 24).toString(8),
        size: dv.getUint32(base + 36),
        mtimeS: dv.getUint32(base + 8),
        mtimeN: dv.getUint32(base + 12),
        ctimeS: dv.getUint32(base),
        ctimeN: dv.getUint32(base + 4),
        dev: dv.getUint32(base + 16),
        ino: dv.getUint32(base + 20),
        uid: dv.getUint32(base + 28),
        gid: dv.getUint32(base + 32),
        flags: flags & 0x4000,
      });
    }

    const exts = [];
    let p = off;
    while (p + 8 <= buf.length - 20) {
      const sig = td.decode(buf.subarray(p, p + 4));
      if (!/^[a-zA-Z]{4}$/.test(sig)) break;
      const size = dv.getUint32(p + 4);
      exts.push({ sig, size });
      p += 8 + size;
    }

    return { version, entries, exts };
  }

  async scanWorktree() {
    const files = new Map();
    const chain = new IgnoreChain();
    let scanned = 0;
    let truncated = false;

    const walk = async (absDir, relDir, depth) => {
      if (truncated) return;

      let pushed = false;
      try {
        const gi = await this.fs.read(absDir + '/.gitignore');
        chain.push(relDir, parseGitignore(gi));
        pushed = true;
      } catch (e) {
        if (e.name !== 'NotFoundError') throw e;
      }

      let entries = [];
      try {
        entries = await this.fs.list(absDir);
      } catch {
        if (pushed) chain.pop();
        return;
      }

      for (const e of entries) {
        if (e.name === '.git') continue;
        const rel = relDir ? relDir + '/' + e.name : e.name;
        if (e.type === 'dir') {
          if (chain.isIgnored(rel, true)) continue;
          if (depth >= 24) continue;
          await walk(e.path, rel, depth + 1);
        } else if (e.type === 'file') {
          if (chain.isIgnored(rel, false)) continue;
          files.set(rel, { path: e.path, size: e.size, mtime: e.mtime });
          scanned++;
          if (scanned >= MAX_SCAN_FILES) {
            truncated = true;
            break;
          }
        }
      }
      if (pushed) chain.pop();
    };

    await walk(this.repo, '', 0);
    return { files, truncated };
  }

  async hashFile(absPath) {
    if (!(typeof crypto !== 'undefined' && crypto.subtle)) {
      throw new GitError('no-crypto', 'Thiếu WebCrypto để tính hash');
    }
    const bytes = b64ToBytes(await this.fs.read(absPath, { encoding: 'base64' }));
    const header = te.encode('blob ' + bytes.length + '\u0000');
    const buf = new Uint8Array(header.length + bytes.length);
    buf.set(header, 0);
    buf.set(bytes, header.length);
    const digest = await crypto.subtle.digest('SHA-1', buf);
    return bytesToHex(new Uint8Array(digest));
  }

  async isModified(entry, file) {
    // Stat info of zero means "unknown" (git read-tree, fresh v4 index): hash instead.
    if (entry.mtimeS) {
      if (entry.size !== file.size) return true;
      if (Math.floor(file.mtime / 1000) === entry.mtimeS) return false;
    }
    if (file.size > MAX_HASH_SIZE) return true;
    const sha = await this.hashFile(file.path);
    return sha !== entry.sha;
  }

  async status() {
    const headTree = this.head.sha ? await this.flatTree((await this.commit(this.head.sha)).tree) : new Map();
    const idx = await this.readIndex();
    const scan = await this.scanWorktree();

    const staged = [];
    const unstaged = [];
    const untracked = [];

    for (const [path, e] of idx.entries) {
      const h = headTree.get(path);
      if (!h) staged.push({ path, status: 'A', oldSha: null, newSha: e.sha, mode: e.mode });
      else if (h.sha !== e.sha || h.mode !== e.mode) {
        staged.push({ path, status: 'M', oldSha: h.sha, newSha: e.sha, mode: e.mode });
      }
    }
    for (const [path, h] of headTree) {
      if (!idx.entries.has(path)) staged.push({ path, status: 'D', oldSha: h.sha, newSha: null, mode: h.mode });
    }

    for (const [path, e] of idx.entries) {
      if (e.mode === '160000') continue;
      const f = scan.files.get(path);
      if (!f) {
        unstaged.push({ path, status: 'D', oldSha: e.sha, newSha: null, mode: e.mode });
        continue;
      }
      if (await this.isModified(e, f)) {
        unstaged.push({ path, status: 'M', oldSha: e.sha, newSha: 'WORKTREE', mode: e.mode });
      }
    }

    for (const [path] of scan.files) {
      if (idx.entries.has(path)) continue;
      untracked.push({ path, status: 'U', oldSha: null, newSha: 'WORKTREE', mode: null });
    }

    const byPath = (a, b) => a.path.localeCompare(b.path);
    staged.sort(byPath);
    unstaged.sort(byPath);
    untracked.sort(byPath);

    return { head: this.head, staged, unstaged, untracked, truncated: scan.truncated };
  }

  async log(limit = 120) {
    const seen = new Set();
    const out = [];
    const queue = this.head.sha ? [this.head.sha] : [];
    while (queue.length && out.length < limit) {
      const sha = queue.shift();
      if (seen.has(sha)) continue;
      seen.add(sha);
      const c = await this.commit(sha);
      out.push(c);
      for (const p of c.parents) if (!seen.has(p)) queue.push(p);
    }
    return out;
  }

  async commitFiles(sha, parentSha) {
    const c = await this.commit(sha);
    const cur = await this.flatTree(c.tree);
    const prev = parentSha ? await this.flatTree((await this.commit(parentSha)).tree) : new Map();

    const files = [];
    for (const [path, e] of cur) {
      const o = prev.get(path);
      if (!o) files.push({ path, status: 'A', oldSha: null, newSha: e.sha, mode: e.mode });
      else if (o.sha !== e.sha || o.mode !== e.mode) {
        files.push({ path, status: 'M', oldSha: o.sha, newSha: e.sha, mode: e.mode });
      }
    }
    for (const [path, e] of prev) {
      if (!cur.has(path)) files.push({ path, status: 'D', oldSha: e.sha, newSha: null, mode: e.mode });
    }
    files.sort((a, b) => a.path.localeCompare(b.path));
    return files;
  }

  async blobText(sha) {
    const o = await this.readObject(sha);
    if (o.type !== 'blob') return { binary: true, size: 0 };
    if (o.size > MAX_BLOB_TEXT) return { tooLarge: true, size: o.size };
    return decodeBlob(o.data);
  }

  async worktreeText(rel) {
    const st = await this.fs.stat(this.repo + '/' + rel);
    if (!st || st.type !== 'file') return { missing: true };
    if (st.size > MAX_BLOB_TEXT) return { tooLarge: true, size: st.size };
    const bytes = b64ToBytes(await this.fs.read(this.repo + '/' + rel, { encoding: 'base64' }));
    return decodeBlob(bytes);
  }

  /* ---------- writing (add / unstage / commit / discard) ---------- */

  async readConfig() {
    const map = {};
    let txt = '';
    try {
      txt = await this.fs.read(this.gitDir + '/config');
    } catch {
      return map;
    }
    let section = '';
    for (const raw of txt.split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('#') || line.startsWith(';')) continue;
      const sec = /^\[([^\]]+)\]$/.exec(line);
      if (sec) { section = sec[1].trim().toLowerCase(); continue; }
      const kv = /^([A-Za-z0-9_.-]+)\s*=\s*(.*)$/.exec(line);
      if (kv) map[section + '.' + kv[1].toLowerCase()] = kv[2];
    }
    return map;
  }

  async userIdentity() {
    const cfg = await this.readConfig();
    let name = cfg['user.name'] || '';
    let email = cfg['user.email'] || '';
    if (!name || !email) {
      const last = this.head.sha ? await this.commit(this.head.sha) : null;
      if (last && last.author) {
        name = name || last.author.name;
        email = email || last.author.email;
      }
    }
    return name && email ? { name, email } : null;
  }

  async isSymlink(rel) {
    const i = rel.lastIndexOf('/');
    const dir = i >= 0 ? this.repo + '/' + rel.slice(0, i) : this.repo;
    const name = i >= 0 ? rel.slice(i + 1) : rel;
    try {
      const entries = await this.fs.list(dir);
      const e = entries.find((x) => x.name === name);
      return !!(e && e.link);
    } catch {
      return false;
    }
  }

  async writeObject(type, data) {
    const header = te.encode(type + ' ' + data.length + '\u0000');
    const full = concatBytes([header, data]);
    const sha = await sha1Bytes(full);
    const path = this.gitDir + '/objects/' + sha.slice(0, 2) + '/' + sha.slice(2);
    if (!(await this.fs.exists(path))) {
      await this.fs.write(path, await deflateZlib(full));
    }
    this._objects.set(sha, { type, size: data.length, data });
    return sha;
  }

  async writeIndex(entries) {
    const names = [...entries.keys()].sort((a, b) => byteCompare(te.encode(a), te.encode(b)));
    const parts = [te.encode('DIRC'), u32(2), u32(names.length)];

    for (const name of names) {
      const e = entries.get(name);
      const nameBytes = te.encode(name);
      const fixed = new Uint8Array(62);
      const dv = new DataView(fixed.buffer);
      dv.setUint32(0, (e.ctimeS || 0) >>> 0);
      dv.setUint32(4, (e.ctimeN || 0) >>> 0);
      dv.setUint32(8, (e.mtimeS || 0) >>> 0);
      dv.setUint32(12, (e.mtimeN || 0) >>> 0);
      dv.setUint32(16, (e.dev || 0) >>> 0);
      dv.setUint32(20, (e.ino || 0) >>> 0);
      dv.setUint32(24, parseInt(e.mode, 8) >>> 0);
      dv.setUint32(28, (e.uid || 0) >>> 0);
      dv.setUint32(32, (e.gid || 0) >>> 0);
      dv.setUint32(36, (e.size || 0) >>> 0);
      fixed.set(hexToBytes(e.sha), 40);
      dv.setUint16(60, Math.min(nameBytes.length, 0x0fff) | ((e.flags || 0) & 0x4000));

      const total = 62 + nameBytes.length;
      const padded = (total + 8) & ~7;
      parts.push(fixed, nameBytes, new Uint8Array(padded - total));
    }

    const body = concatBytes(parts);
    const out = concatBytes([body, hexToBytes(await sha1Bytes(body))]);
    await this.fs.write(this.gitDir + '/index', out);
    return out;
  }

  async _stageOne(idx, rel) {
    const abs = this.repo + '/' + rel;
    const st = await this.fs.stat(abs);

    if (!st) {
      if (!idx.entries.has(rel)) return null;
      idx.entries.delete(rel);
      return 'D';
    }
    if (st.type !== 'file') throw new GitError('not-a-file', 'Không phải file: ' + rel);
    if (await this.isSymlink(rel)) throw new GitError('symlink', 'Chưa hỗ trợ stage symlink: ' + rel);

    const bytes = b64ToBytes(await this.fs.read(abs, { encoding: 'base64' }));
    const sha = await this.writeObject('blob', bytes);
    const old = idx.entries.get(rel);
    const now = Date.now();

    idx.entries.set(rel, {
      path: rel,
      sha,
      mode: old ? old.mode : '100644',
      ctimeS: Math.floor(now / 1000),
      ctimeN: (now % 1000) * 1e6,
      mtimeS: Math.floor(st.mtime / 1000),
      mtimeN: Math.floor((st.mtime % 1000) * 1e6),
      dev: 0,
      ino: 0,
      uid: 0,
      gid: 0,
      size: st.size,
      flags: old ? old.flags : 0,
    });
    return old ? 'M' : 'A';
  }

  async stageFile(rel) {
    return (await this.stageMany([rel]))[0] || null;
  }

  async stageMany(rels) {
    const idx = await this.readIndex();
    const out = [];
    for (const rel of rels) {
      const status = await this._stageOne(idx, rel);
      if (status) out.push({ path: rel, status });
    }
    if (out.length) await this.writeIndex(idx.entries);
    return out;
  }

  async _unstageOne(idx, headTree, rel) {
    const h = headTree.get(rel);
    if (h) {
      idx.entries.set(rel, {
        path: rel, sha: h.sha, mode: h.mode,
        ctimeS: 0, ctimeN: 0, mtimeS: 0, mtimeN: 0,
        dev: 0, ino: 0, uid: 0, gid: 0, size: 0, flags: 0,
      });
    } else {
      idx.entries.delete(rel);
    }
  }

  async unstageFile(rel) {
    return this.unstageMany([rel]);
  }

  async unstageMany(rels) {
    if (!rels.length) return 0;
    const idx = await this.readIndex();
    const headTree = this.head.sha ? await this.flatTree((await this.commit(this.head.sha)).tree) : new Map();
    for (const rel of rels) await this._unstageOne(idx, headTree, rel);
    await this.writeIndex(idx.entries);
    return rels.length;
  }

  // Restore the working tree file from the index (or delete an untracked file).
  async discardFile(rel) {
    const abs = this.repo + '/' + rel;
    const idx = await this.readIndex();
    const e = idx.entries.get(rel);
    const st = await this.fs.stat(abs);

    if (!e) {
      if (st) await this.fs.delete(abs);
      return;
    }
    const o = await this.readObject(e.sha);
    if (o.type !== 'blob') throw new GitError('bad-object', 'Không phải blob: ' + rel);
    await this.fs.write(abs, o.data);
  }

  async writeTreeFromEntries(entries) {
    const root = { files: [], dirs: new Map() };
    for (const [path, e] of entries) {
      const parts = path.split('/');
      let node = root;
      for (let i = 0; i < parts.length - 1; i++) {
        let d = node.dirs.get(parts[i]);
        if (!d) { d = { files: [], dirs: new Map() }; node.dirs.set(parts[i], d); }
        node = d;
      }
      node.files.push({ name: parts[parts.length - 1], mode: e.mode, sha: e.sha });
    }

    const writeNode = async (node) => {
      const items = node.files.map((f) => ({ name: f.name, mode: f.mode, sha: f.sha, isTree: false }));
      for (const [name, child] of node.dirs) {
        items.push({ name, mode: '40000', sha: await writeNode(child), isTree: true });
      }
      items.sort(treeCompare);
      const parts = [];
      for (const it of items) {
        parts.push(te.encode(it.mode + ' ' + it.name + '\u0000'));
        parts.push(hexToBytes(it.sha));
      }
      return this.writeObject('tree', concatBytes(parts));
    };

    return writeNode(root);
  }

  async updateRef(newSha, oldSha, ident, subject, amend) {
    const now = Math.floor(Date.now() / 1000);
    const tz = timezoneOffset(new Date());
    const zeros = '0'.repeat(40);
    const line = (old) => old + ' ' + newSha + ' ' + ident.name + ' <' + ident.email + '> '
      + now + ' ' + tz + '\t' + (amend ? 'commit (amend): ' : 'commit: ') + subject + '\n';

    const hasLog = await this.fs.exists(this.gitDir + '/logs/HEAD');
    const cfg = await this.readConfig();
    const shouldLog = hasLog || cfg['core.logallrefupdates'] !== 'false';

    if (this.head.detached) {
      await this.fs.write(this.gitDir + '/HEAD', newSha + '\n');
      if (shouldLog) await this.fs.write(this.gitDir + '/logs/HEAD', line(oldSha || zeros), { append: true });
    } else {
      const ref = this.head.ref;
      await this.fs.write(this.gitDir + '/' + ref, newSha + '\n');
      if (shouldLog) {
        await this.fs.write(this.gitDir + '/logs/HEAD', line(oldSha || zeros), { append: true });
        await this.fs.write(this.gitDir + '/logs/' + ref, line(oldSha || zeros), { append: true });
      }
    }
    this.head = { ref: this.head.ref, sha: newSha, detached: this.head.detached };
  }

  async createCommit({ message, amend = false, identity }) {
    if (!message || !message.trim()) throw new GitError('empty-message', 'Commit message đang trống');
    if (!identity || !identity.name || !identity.email) {
      throw new GitError('no-identity', 'Thiếu user.name / user.email');
    }

    const idx = await this.readIndex();
    if (!idx.entries.size) throw new GitError('nothing-staged', 'Chưa stage file nào');
    const bad = (idx.exts || []).find((x) => x.sig === 'link' || x.sig === 'sdir');
    if (bad) throw new GitError('unsupported-index', 'Index dùng split/sparse (' + bad.sig + '), chưa hỗ trợ ghi.');

    const oldHead = this.head.sha;
    const oldCommit = oldHead ? await this.commit(oldHead) : null;
    const parents = amend
      ? (oldCommit ? oldCommit.parents.slice() : [])
      : (oldHead ? [oldHead] : []);

    const tree = await this.writeTreeFromEntries(idx.entries);
    const now = Math.floor(Date.now() / 1000);
    const tz = timezoneOffset(new Date());
    const author = amend && oldCommit && oldCommit.author ? oldCommit.author : identity;
    const committer = identity;
    const subject = message.trim().split('\n')[0];
    const body = message.replace(/\r\n/g, '\n').replace(/\s+$/, '') + '\n';

    let text = 'tree ' + tree + '\n';
    for (const p of parents) text += 'parent ' + p + '\n';
    text += 'author ' + author.name + ' <' + author.email + '> ' + now + ' ' + tz + '\n';
    text += 'committer ' + committer.name + ' <' + committer.email + '> ' + now + ' ' + tz + '\n';
    text += '\n' + body;

    const sha = await this.writeObject('commit', te.encode(text));
    await this.updateRef(sha, oldHead, committer, subject, amend);
    this._commits.delete(sha);
    return sha;
  }
}


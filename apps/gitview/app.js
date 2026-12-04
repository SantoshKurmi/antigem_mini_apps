// Git View — xem changes, history, commit và diff của một repo git trên máy.
import { Git, GitError } from './lib/git.js';
import { diffLines, diffStats, toHunks } from './lib/diff.js';

const AG = window.AntiGem;
const $ = (id) => document.getElementById(id);

const els = {
  content: $('content'),
  title: $('title'),
  sub: $('sub'),
  back: $('back'),
  navbar: $('navbar'),
  refresh: $('refresh'),
  menu: $('menu'),
};

const sheet = {
  scrim: $('commit-scrim'),
  root: $('commit-sheet'),
  title: $('commit-sheet-title'),
  msg: $('commit-msg'),
  hint: $('commit-hint'),
  submit: $('commit-submit'),
  cancel: $('commit-cancel'),
  close: $('commit-close'),
};

const S = {
  repo: AG.storage.get('repo', ''),
  tab: AG.storage.get('tab', 'changes'),
  view: 'main',
  git: null,
  status: null,
  commits: [],
  loading: false,
  error: null,
  commit: null,
  diff: null,
  returnTo: null,
  canWrite: false,
  probeDir: null,
  commitMode: null,
  busy: false,
};

let refreshToken = 0;

/* ---------- helpers ---------- */

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function repoName(path) {
  if (!path) return 'Git View';
  const parts = path.replace(/\/+$/, '').split('/');
  return parts[parts.length - 1] || path;
}

function branchName() {
  const h = S.status && S.status.head;
  if (!h) return '';
  if (h.detached) return 'detached@' + String(h.sha || '').slice(0, 7);
  return String(h.ref || '').replace('refs/heads/', '');
}

function relTime(ts) {
  if (!ts) return '';
  const s = Math.floor(Date.now() / 1000 - ts);
  if (s < 60) return 'vừa xong';
  if (s < 3600) return Math.floor(s / 60) + ' phút trước';
  if (s < 86400) return Math.floor(s / 3600) + ' giờ trước';
  if (s < 86400 * 30) return Math.floor(s / 86400) + ' ngày trước';
  const d = new Date(ts * 1000);
  return d.toLocaleDateString('vi-VN');
}

function fullTime(ts) {
  if (!ts) return '';
  const d = new Date(ts * 1000);
  return d.toLocaleString('vi-VN');
}

function pathHtml(path) {
  const slash = path.lastIndexOf('/');
  let dir = slash >= 0 ? path.slice(0, slash + 1) : '';
  const name = slash >= 0 ? path.slice(slash + 1) : path;
  if (dir.length > 28) dir = '\u2026' + dir.slice(-28);
  return '<span class="fname">'
    + (dir ? '<span class="fdir">' + esc(dir) + '</span>' : '')
    + '<span class="fbase">' + esc(name) + '</span></span>';
}

function describeError(e) {
  if (!e) return 'Lỗi không rõ';
  if (e.name === 'NotAllowedError') return 'App chưa được cấp quyền với folder này (hoặc chỉ được đọc).';
  if (e.code === 'packed') return e.message;
  if (e.name === 'NotFoundError') return 'Không tìm thấy file.';
  return e.message || String(e);
}

function loadingHtml(text = 'Đang đọc repo…') {
  return '<div class="center"><span class="ag-spinner"></span><p class="muted">' + esc(text) + '</p></div>';
}

function emptyHtml(icon, title, text) {
  return '<div class="ag-empty"><div class="ag-empty-icon">' + esc(icon) + '</div>'
    + '<div class="ag-empty-title">' + esc(title) + '</div><p>' + esc(text) + '</p></div>';
}

function errorHtml(msg) {
  return '<div class="card err"><div class="err-title">Không đọc được repo</div>'
    + '<p>' + esc(msg) + '</p>'
    + '<div class="row"><button class="ag-btn ag-btn-tonal" data-act="retry">Thử lại</button>'
    + '<button class="ag-btn ag-btn-text" data-act="pick">Đổi repo</button></div></div>';
}

/* ---------- data ---------- */

async function detectRepo() {
  const candidates = ['~/projects/aimbot'];
  try {
    const folders = await AG.fs.folders();
    for (const f of folders) {
      if (!f || !f.path || f.path === 'data') continue;
      if (!candidates.includes(f.path)) candidates.push(f.path);
    }
  } catch { /* ignore */ }

  for (const c of candidates) {
    try {
      if (await AG.fs.exists(c + '/.git')) return c;
    } catch { /* ignore */ }
  }
  return '';
}

async function refresh() {
  const token = ++refreshToken;
  if (!S.repo) { render(); return; }
  S.loading = true;
  S.error = null;
  render();

  try {
    const git = new Git(AG.fs, S.repo);
    await git.init();
    const status = await git.status();
    const commits = await git.log(120);
    if (token !== refreshToken) return;
    S.git = git;
    S.status = status;
    S.commits = commits;
    S.canWrite = await probeWrite(git.gitDir);
    S.loading = false;
    S.error = null;
    render();
  } catch (e) {
    if (token !== refreshToken) return;
    S.loading = false;
    S.error = describeError(e);
    render();
  }
}

// A tiny write into .git tells us whether the current grant is read-only.
async function probeWrite(gitDir) {
  if (S.probeDir === gitDir) return S.canWrite;
  S.probeDir = gitDir;
  const probe = gitDir + '/.gitview-probe';
  try {
    await AG.fs.write(probe, 'probe');
    try { await AG.fs.delete(probe); } catch { /* ignore */ }
    return true;
  } catch {
    return false;
  }
}

/* ---------- rendering ---------- */

function updateChrome() {
  const inDetail = S.view !== 'main';
  els.back.hidden = !inDetail;
  els.navbar.hidden = inDetail;
  els.title.textContent = S.repo ? repoName(S.repo) : 'Git View';

  let sub = '';
  if (S.status) {
    const branch = branchName();
    const sha = S.status.head.sha ? S.status.head.sha.slice(0, 7) : 'chưa có commit';
    sub = branch ? branch + ' · ' + sha : sha;
  }
  els.sub.textContent = sub;

  for (const btn of els.navbar.querySelectorAll('[data-tab]')) {
    btn.classList.toggle('is-active', btn.dataset.tab === S.tab);
  }
}

function render() {
  updateChrome();
  if (S.view === 'commit') renderCommit();
  else if (S.view === 'diff') renderDiff();
  else renderMain();
}

function renderMain() {
  if (!S.repo) {
    els.content.innerHTML = '<div class="card">'
      + '<div class="card-title">Chọn một repo git</div>'
      + '<p class="muted">App đọc trực tiếp folder <code>.git</code> trên máy. Chọn folder gốc của repo.</p>'
      + '<button class="ag-btn ag-btn-block" data-act="pick">Chọn folder repo</button>'
      + '</div>';
    return;
  }
  if (S.error) { els.content.innerHTML = errorHtml(S.error); return; }
  if (S.loading && !S.status) { els.content.innerHTML = loadingHtml(); return; }
  if (!S.status) { els.content.innerHTML = loadingHtml(); return; }

  els.content.innerHTML = repoCardHtml() + (S.tab === 'changes' ? changesHtml() : historyHtml());
}

function repoCardHtml() {
  const st = S.status;
  const branch = branchName();
  const headC = S.commits.find((c) => c.sha === st.head.sha);
  const changes = st.staged.length + st.unstaged.length + st.untracked.length;

  return '<div class="repo-card">'
    + '<div class="repo-top">'
    + '<span class="branch"><span class="ico">⌥</span>' + esc(branch || '—') + '</span>'
    + '<span class="chip ' + (changes ? 'chip-dirty' : 'chip-clean') + '">'
    + (changes ? changes + ' thay đổi' : 'sạch') + '</span>'
    + '</div>'
    + '<div class="head-line">'
    + (st.head.sha
      ? '<code>' + esc(st.head.sha.slice(0, 7)) + '</code> <span>' + esc(headC ? headC.subject : '') + '</span>'
      : '<span class="muted">Chưa có commit nào</span>')
    + '</div>'
    + '<div class="repo-meta">' + S.commits.length + ' commit · ' + esc(S.repo) + '</div>'
    + '</div>';
}

function fileRow(e, kind, idx) {
  const letter = e.status === 'U' ? 'U' : e.status;

  return '<div class="file-row">'
    + '<button class="file-main" data-act="diff" data-kind="' + esc(kind) + '"'
    + ' data-path="' + esc(e.path) + '"'
    + ' data-old="' + esc(e.oldSha || '') + '"'
    + ' data-new="' + esc(e.newSha || '') + '">'
    + '<span class="badge b-' + letter.toLowerCase() + '">' + letter + '</span>'
    + pathHtml(e.path)
    + '<span class="fstats" data-stats-idx="' + idx + '"></span>'
    + '<span class="chev">›</span>'
    + '</button>'
    + '<button class="file-more" data-act="file-menu" data-kind="' + esc(kind) + '"'
    + ' data-path="' + esc(e.path) + '" aria-label="Tuỳ chọn cho ' + esc(e.path) + '">⋯</button>'
    + '</div>';
}

function sectionHtml(title, list, kind, startIdx, action) {
  if (!list.length) return '';
  let html = '<div class="section-head"><span>' + esc(title) + '</span>'
    + '<span class="sh-right">'
    + (action ? '<button class="mini-btn" data-act="' + esc(action.act) + '">' + esc(action.label) + '</button>' : '')
    + '<span class="count">' + list.length + '</span></span></div>';
  html += '<div class="file-list">';
  list.forEach((e, i) => { html += fileRow(e, kind, startIdx + i); });
  html += '</div>';
  return html;
}

function readOnlyHtml() {
  return '<div class="card ro-card"><div class="ro-row">'
    + '<span class="ro-ico">🔒</span><div>'
    + '<div class="ro-title">Chế độ chỉ đọc</div>'
    + '<p class="muted">Folder này mới chỉ được cấp quyền đọc. Chọn lại folder repo để bật stage, commit và discard.</p>'
    + '</div></div>'
    + '<button class="ag-btn ag-btn-tonal ag-btn-block" data-act="pick">Cấp quyền ghi</button>'
    + '</div>';
}

function changesHtml() {
  const st = S.status;
  const total = st.staged.length + st.unstaged.length + st.untracked.length;
  if (!total) {
    return (S.canWrite ? '' : readOnlyHtml())
      + emptyHtml('✓', 'Working tree sạch', 'Không có thay đổi nào so với HEAD.');
  }

  let html = S.canWrite ? '' : readOnlyHtml();

  if (S.canWrite && st.staged.length) {
    html += '<div class="commit-bar"><button class="ag-btn ag-btn-block" data-act="commit-open">'
      + 'Commit ' + st.staged.length + ' file đã stage</button></div>';
  }

  const action = (act, label) => (S.canWrite ? { act, label } : null);

  let idx = 0;
  html += sectionHtml('Staged', st.staged, 'staged', idx,
    action('unstage-all', 'Bỏ stage tất cả'));
  idx += st.staged.length;
  html += sectionHtml('Unstaged', st.unstaged, 'unstaged', idx,
    action('stage-all-unstaged', 'Stage tất cả'));
  idx += st.unstaged.length;
  html += sectionHtml('Untracked', st.untracked, 'untracked', idx,
    action('stage-all-untracked', 'Stage tất cả'));

  if (st.truncated) html += '<p class="note">Repo quá lớn, danh sách có thể bị cắt.</p>';
  return html;
}

function historyHtml() {
  if (!S.commits.length) return emptyHtml('◷', 'Chưa có commit', 'Repo này chưa có lịch sử.');

  let html = '<div class="section-head"><span>History</span><span class="count">' + S.commits.length + '</span></div>';
  html += '<div class="commit-list">';
  for (const c of S.commits) {
    const author = (c.author && c.author.name) || '?';
    const ts = (c.committer && c.committer.ts) || (c.author && c.author.ts) || 0;
    html += '<button class="commit-row" data-act="commit" data-sha="' + esc(c.sha) + '">'
      + '<span class="sha">' + esc(c.sha.slice(0, 7)) + '</span>'
      + '<span class="cbody">'
      + '<span class="csubj">' + esc(c.subject || '(không có message)') + '</span>'
      + '<span class="cmeta">' + esc(author) + ' · ' + esc(relTime(ts))
      + (c.parents.length > 1 ? ' · merge' : '') + '</span>'
      + '</span>'
      + '<span class="chev">›</span>'
      + '</button>';
  }
  html += '</div>';
  return html;
}

/* ---------- commit view ---------- */

async function openCommit(sha) {
  S.view = 'commit';
  S.commit = null;
  S.returnTo = null;
  els.content.scrollTop = 0;
  render();

  try {
    const c = await S.git.commit(sha);
    const parent = c.parents[0] || null;
    const files = await S.git.commitFiles(sha, parent);
    S.commit = { c, parent, files };
    render();
    fillCommitStats(files);
  } catch (e) {
    S.view = 'main';
    render();
    AG.ui.toast(describeError(e));
  }
}

function renderCommit() {
  if (!S.commit) { els.content.innerHTML = loadingHtml('Đang đọc commit…'); return; }
  const { c, parent, files } = S.commit;
  const author = (c.author && c.author.name) || '?';
  const ts = (c.committer && c.committer.ts) || (c.author && c.author.ts) || 0;

  let html = '<div class="commit-head">'
    + '<div class="commit-subject">' + esc(c.subject || '(không có message)') + '</div>'
    + '<div class="commit-meta">'
    + '<code>' + esc(c.sha.slice(0, 7)) + '</code>'
    + '<span>' + esc(author) + '</span>'
    + '<span>' + esc(fullTime(ts)) + '</span>'
    + '</div>';

  if (c.body) {
    html += '<pre class="commit-body">' + esc(c.body.trim()) + '</pre>';
  }

  html += '<div class="commit-links">'
    + (parent
      ? 'so với parent <button class="linkbtn" data-act="commit" data-sha="' + esc(parent) + '"><code>' + esc(parent.slice(0, 7)) + '</code></button>'
      : 'commit gốc (root)')
    + '</div></div>';

  if (!files.length) {
    html += '<p class="note">Commit này không đổi file nào (merge rỗng?).</p>';
    els.content.innerHTML = html;
    return;
  }

  html += '<div class="section-head"><span>Files</span><span class="count">' + files.length + '</span></div>';
  html += '<div class="file-list">';
  files.forEach((f, i) => {
    html += '<button class="file-row" data-act="diff" data-kind="commit"'
      + ' data-path="' + esc(f.path) + '"'
      + ' data-old="' + esc(f.oldSha || '') + '"'
      + ' data-new="' + esc(f.newSha || '') + '">'
      + '<span class="badge b-' + f.status.toLowerCase() + '">' + f.status + '</span>'
      + pathHtml(f.path)
      + '<span class="fstats" data-stats-idx="' + i + '"></span>'
      + '<span class="chev">›</span>'
      + '</button>';
  });
  html += '</div>';
  els.content.innerHTML = html;
}

async function fillCommitStats(files) {
  let done = 0;
  for (let i = 0; i < files.length; i++) {
    if (done >= 60) break;
    const f = files[i];
    try {
      const a = f.oldSha ? await S.git.blobText(f.oldSha) : { text: '' };
      const b = f.newSha ? await S.git.blobText(f.newSha) : { text: '' };
      if (a.text == null || b.text == null) continue;
      const st = diffStats(diffLines(a.text, b.text));
      done++;
      const el = els.content.querySelector('[data-stats-idx="' + i + '"]');
      if (el) el.innerHTML = '<span class="add">+' + st.add + '</span><span class="del">−' + st.del + '</span>';
    } catch { /* skip */ }
  }
}

/* ---------- diff view ---------- */

async function openDiff(req) {
  S.returnTo = S.view === 'commit' && S.commit ? { view: 'commit', sha: S.commit.c.sha } : { view: 'main' };
  S.view = 'diff';
  S.diff = Object.assign({}, req, { loading: true });
  els.content.scrollTop = 0;
  render();

  try {
    const a = req.oldSha ? await S.git.blobText(req.oldSha) : { text: '' };
    const b = req.newSha === 'WORKTREE'
      ? await S.git.worktreeText(req.path)
      : req.newSha ? await S.git.blobText(req.newSha) : { text: '' };

    if (a.binary || b.binary) {
      S.diff = Object.assign({}, req, { binary: true });
    } else if (a.tooLarge || b.tooLarge || a.missing || b.missing) {
      S.diff = Object.assign({}, req, { unavailable: true });
    } else {
      const ops = diffLines(a.text || '', b.text || '');
      const stats = diffStats(ops);
      S.diff = Object.assign({}, req, {
        hunks: toHunks(ops), add: stats.add, del: stats.del, empty: ops.every((o) => o.t === 'ctx'),
      });
    }
  } catch (e) {
    S.diff = Object.assign({}, req, { error: describeError(e) });
  }
  render();
}

function diffRow(op) {
  const cls = op.t === 'add' ? 'add' : op.t === 'del' ? 'del' : 'ctx';
  const sign = op.t === 'add' ? '+' : op.t === 'del' ? '−' : ' ';
  return '<div class="dl ' + cls + '">'
    + '<span class="ln">' + (op.a == null ? '' : op.a) + '</span>'
    + '<span class="ln">' + (op.b == null ? '' : op.b) + '</span>'
    + '<span class="sign">' + sign + '</span>'
    + '<span class="tx">' + esc(op.text) + '</span>'
    + '</div>';
}

function diffActionsHtml(d) {
  if (!d || d.loading) return '';
  const p = esc(d.path);
  let btns = '';
  if (S.canWrite) {
    if (d.kind === 'staged') {
      btns += '<button class="ag-btn ag-btn-tonal ag-btn-sm" data-act="unstage-one" data-path="' + p + '">Bỏ stage</button>';
    } else if (d.kind === 'unstaged' || d.kind === 'untracked') {
      btns += '<button class="ag-btn ag-btn-tonal ag-btn-sm" data-act="stage-one" data-path="' + p + '">Stage</button>';
      btns += '<button class="ag-btn ag-btn-text ag-btn-sm" data-act="discard-one" data-kind="' + esc(d.kind) + '" data-path="' + p + '">'
        + (d.kind === 'untracked' ? 'Xoá file' : 'Huỷ thay đổi') + '</button>';
    }
  }
  btns += '<button class="ag-btn ag-btn-text ag-btn-sm" data-act="copy-path" data-path="' + p + '">Copy path</button>';
  return '<div class="diff-actions">' + btns + '</div>';
}

function renderDiff() {
  const d = S.diff;
  if (!d) return;
  if (d.loading) { els.content.innerHTML = loadingHtml('Đang tính diff…'); return; }

  const kindLabel = d.kind === 'staged' ? 'staged'
    : d.kind === 'unstaged' ? 'unstaged'
      : d.kind === 'untracked' ? 'untracked' : 'commit';

  let html = '<div class="diff-head">'
    + '<div class="diff-path">' + esc(d.path) + '</div>'
    + '<div class="diff-meta"><span class="pill">' + esc(kindLabel) + '</span>'
    + (d.add != null ? '<span class="add">+' + d.add + '</span><span class="del">−' + d.del + '</span>' : '')
    + '</div></div>';

  html += diffActionsHtml(d);

  if (d.error) {
    html += '<p class="note">' + esc(d.error) + '</p>';
  } else if (d.binary) {
    html += '<p class="note">File nhị phân — không hiển thị diff.</p>';
  } else if (d.unavailable) {
    html += '<p class="note">File quá lớn hoặc không còn tồn tại để so sánh.</p>';
  } else if (d.empty) {
    html += '<p class="note">Không có thay đổi nội dung (chỉ đổi mode?).</p>';
  } else {
    html += '<div class="diff">';
    for (const h of d.hunks) {
      html += '<div class="hunk">' + esc(h.header) + '</div>';
      for (const op of h.ops) html += diffRow(op);
    }
    html += '</div>';
  }

  els.content.innerHTML = html;
}

/* ---------- actions ---------- */

function goBack() {
  if (S.view === 'diff') {
    if (S.returnTo && S.returnTo.view === 'commit') openCommit(S.returnTo.sha);
    else { S.view = 'main'; S.diff = null; render(); }
  } else if (S.view === 'commit') {
    S.view = 'main';
    S.commit = null;
    render();
  }
}

async function pickRepo() {
  try {
    const picked = await AG.fs.pickFolder();
    if (!picked) return;
    if (!(await AG.fs.exists(picked.path + '/.git'))) {
      AG.ui.toast('Folder này không phải git repo');
      return;
    }
    S.repo = picked.path;
    AG.storage.set('repo', S.repo);
    S.status = null;
    S.commits = [];
    S.error = null;
    S.probeDir = null;
    S.canWrite = false;
    S.view = 'main';
    S.tab = 'changes';
    AG.storage.set('tab', S.tab);
    await refresh();
  } catch (e) {
    await AG.ui.alert({ title: 'Không mở được folder', message: describeError(e) });
  }
}

async function grant() {
  try {
    await AG.permissions.request('storage');
  } catch { /* ignore */ }
  refresh();
}

/* ---------- write actions ---------- */

async function needWrite() {
  const ok = await AG.ui.confirm({
    title: 'Repo đang chỉ đọc',
    message: 'App cần quyền ghi vào folder repo. Chọn lại folder này để cấp quyền ghi?',
    ok: 'Chọn folder',
    cancel: 'Để sau',
  });
  if (ok) await pickRepo();
}

function handleWriteError(e) {
  if (e && e.name === 'NotAllowedError') {
    S.canWrite = false;
    S.probeDir = null;
    render();
    needWrite();
    return;
  }
  AG.ui.alert({ title: 'Không ghi được', message: describeError(e) });
}

async function runWrite(fn, successText) {
  if (!S.canWrite) { needWrite(); return; }
  if (S.busy) return;
  S.busy = true;
  try {
    const res = await fn();
    if (S.view !== 'main') { S.view = 'main'; S.diff = null; S.commit = null; }
    AG.device.haptic('success');
    AG.ui.toast(successText);
    await refresh();
  } catch (e) {
    handleWriteError(e);
  } finally {
    S.busy = false;
  }
}

async function stagePaths(paths) {
  if (!paths || !paths.length) return;
  if (!S.canWrite) { needWrite(); return; }
  if (paths.length > 40) {
    const ok = await AG.ui.confirm({
      title: 'Stage ' + paths.length + ' file?',
      message: 'Khá nhiều file, có thể mất vài giây.',
      ok: 'Stage',
    });
    if (!ok) return;
  }
  await runWrite(() => S.git.stageMany(paths), 'Đã stage ' + paths.length + ' file');
}

async function unstagePaths(paths) {
  if (!paths || !paths.length) return;
  await runWrite(() => S.git.unstageMany(paths), 'Đã bỏ stage ' + paths.length + ' file');
}

async function discardPath(path, kind) {
  const untracked = kind === 'untracked';
  const ok = await AG.ui.confirm({
    title: untracked ? 'Xoá file?' : 'Huỷ thay đổi?',
    message: untracked
      ? path + '\n\nFile chưa được track nên sẽ bị xoá khỏi máy.'
      : path + '\n\nNội dung sẽ trở về như trong index.',
    ok: untracked ? 'Xoá' : 'Huỷ thay đổi',
    destructive: true,
  });
  if (!ok) return;
  await runWrite(() => S.git.discardFile(path), 'Đã huỷ thay đổi');
}

async function fileMenu(btn) {
  const kind = btn.dataset.kind;
  const path = btn.dataset.path;
  const items = [];
  if (S.canWrite) {
    if (kind === 'unstaged' || kind === 'untracked') items.push({ id: 'stage', label: 'Stage file', icon: '＋' });
    if (kind === 'staged') items.push({ id: 'unstage', label: 'Bỏ stage', icon: '－' });
    if (kind === 'unstaged') items.push({ id: 'discard', label: 'Huỷ thay đổi', icon: '⟲', destructive: true });
    if (kind === 'untracked') items.push({ id: 'discard', label: 'Xoá file', icon: '🗑', destructive: true });
  }
  items.push({ id: 'copy', label: 'Copy đường dẫn', icon: '⧉' });

  const choice = await AG.ui.sheet({ title: path, items });
  if (!choice) return;
  if (choice === 'stage') await stagePaths([path]);
  else if (choice === 'unstage') await unstagePaths([path]);
  else if (choice === 'discard') await discardPath(path, kind);
  else if (choice === 'copy') {
    await AG.device.copy(path);
    AG.ui.toast('Đã copy đường dẫn');
  }
}

/* ---------- commit sheet ---------- */

function openCommitSheet(mode) {
  if (!S.status) return;
  if (!S.canWrite) { needWrite(); return; }
  if (mode === 'amend' && !S.status.head.sha) {
    AG.ui.toast('Chưa có commit để sửa');
    return;
  }
  S.commitMode = mode;
  sheet.title.textContent = mode === 'amend' ? 'Sửa commit gần nhất' : 'Commit';
  sheet.submit.textContent = mode === 'amend' ? 'Lưu (amend)' : 'Commit';
  const headC = mode === 'amend' ? S.commits.find((c) => c.sha === S.status.head.sha) : null;
  sheet.msg.value = headC ? [headC.subject || '', headC.body || ''].filter(Boolean).join('\n\n') : '';
  sheet.hint.textContent = mode === 'amend'
    ? 'Thay commit ' + S.status.head.sha.slice(0, 7) + ' bằng commit mới, giữ author cũ.'
    : S.status.staged.length + ' file đã stage.';
  sheet.submit.disabled = false;
  sheet.scrim.hidden = false;
  sheet.root.hidden = false;
  setTimeout(() => sheet.msg.focus(), 60);
}

function closeCommitSheet() {
  sheet.scrim.hidden = true;
  sheet.root.hidden = true;
  sheet.submit.disabled = false;
  S.commitMode = null;
}

async function resolveIdentity() {
  if (!S.git) return null;
  let ident = await S.git.userIdentity();
  if (ident) return ident;
  const saved = AG.storage.get('identity', null);
  if (saved && saved.name && saved.email) return saved;

  const name = await AG.ui.prompt({
    title: 'Thiếu user.name',
    message: 'Tên tác giả cho commit',
    value: '',
    placeholder: 'Nguyễn Văn A',
    ok: 'Tiếp',
  });
  if (name === null || !name.trim()) return null;
  const email = await AG.ui.prompt({
    title: 'Thiếu user.email',
    message: 'Email tác giả',
    value: '',
    placeholder: 'you@example.com',
    ok: 'Lưu',
  });
  if (email === null || !email.trim()) return null;

  const id = { name: name.trim(), email: email.trim() };
  AG.storage.set('identity', id);
  return id;
}

async function submitCommit() {
  if (S.busy || !S.git) return;
  const message = sheet.msg.value.trim();
  if (!message) {
    AG.ui.toast('Nhập commit message đã');
    sheet.msg.focus();
    return;
  }
  const mode = S.commitMode;
  sheet.submit.disabled = true;
  try {
    const identity = await resolveIdentity();
    if (!identity) { sheet.submit.disabled = false; return; }
    const sha = await S.git.createCommit({ message, amend: mode === 'amend', identity });
    closeCommitSheet();
    AG.device.haptic('success');
    AG.ui.toast('Đã commit ' + sha.slice(0, 7));
    S.view = 'main';
    S.diff = null;
    S.commit = null;
    await refresh();
  } catch (e) {
    sheet.submit.disabled = false;
    handleWriteError(e);
  }
}

els.content.addEventListener('click', (ev) => {
  const btn = ev.target.closest('[data-act]');
  if (!btn) return;
  const act = btn.dataset.act;
  AG.device.haptic('light');
  if (act === 'diff') {
    openDiff({
      kind: btn.dataset.kind,
      path: btn.dataset.path,
      oldSha: btn.dataset.old || null,
      newSha: btn.dataset.new || null,
    });
  } else if (act === 'commit') {
    openCommit(btn.dataset.sha);
  } else if (act === 'file-menu') {
    fileMenu(btn);
  } else if (act === 'stage-one') {
    stagePaths([btn.dataset.path]);
  } else if (act === 'unstage-one') {
    unstagePaths([btn.dataset.path]);
  } else if (act === 'discard-one') {
    discardPath(btn.dataset.path, btn.dataset.kind);
  } else if (act === 'stage-all-unstaged') {
    stagePaths(S.status ? S.status.unstaged.map((f) => f.path) : []);
  } else if (act === 'stage-all-untracked') {
    stagePaths(S.status ? S.status.untracked.map((f) => f.path) : []);
  } else if (act === 'unstage-all') {
    unstagePaths(S.status ? S.status.staged.map((f) => f.path) : []);
  } else if (act === 'commit-open') {
    openCommitSheet('commit');
  } else if (act === 'copy-path') {
    AG.device.copy(btn.dataset.path);
    AG.ui.toast('Đã copy đường dẫn');
  } else if (act === 'pick') {
    pickRepo();
  } else if (act === 'retry') {
    if (S.error && /quyền/.test(S.error)) grant();
    else refresh();
  } else if (act === 'grant') {
    grant();
  }
});

els.navbar.addEventListener('click', (ev) => {
  const btn = ev.target.closest('[data-tab]');
  if (!btn) return;
  S.tab = btn.dataset.tab;
  AG.storage.set('tab', S.tab);
  AG.device.haptic('selection');
  render();
});

els.back.addEventListener('click', () => { goBack(); });
els.refresh.addEventListener('click', () => { AG.device.haptic('light'); refresh(); });

els.menu.addEventListener('click', async () => {
  const items = [{ id: 'repo', label: 'Đổi repo…', icon: '📁' }];
  if (S.status && S.status.staged.length) items.push({ id: 'commit', label: 'Commit…', icon: '✓' });
  if (S.status && S.status.head.sha) items.push({ id: 'amend', label: 'Sửa commit gần nhất…', icon: '✎' });
  items.push({ id: 'refresh', label: 'Tải lại', icon: '⟳' });
  items.push({ id: 'copy', label: 'Copy đường dẫn', icon: '⧉' });
  items.push({ id: 'info', label: 'Thông tin repo', icon: 'ⓘ' });
  if (!S.canWrite) items.push({ id: 'write', label: 'Cấp quyền ghi…', icon: '🔒' });

  const choice = await AG.ui.sheet({ title: repoName(S.repo), items });
  if (choice === 'repo') pickRepo();
  else if (choice === 'commit') openCommitSheet('commit');
  else if (choice === 'amend') openCommitSheet('amend');
  else if (choice === 'write') needWrite();
  else if (choice === 'refresh') refresh();
  else if (choice === 'copy') {
    await AG.device.copy(S.repo);
    AG.ui.toast('Đã copy đường dẫn');
  } else if (choice === 'info') {
    if (!S.status) return;
    let branches = [];
    try { branches = await S.git.branches(); } catch { /* ignore */ }
    await AG.ui.alert({
      title: 'Thông tin repo',
      message: S.repo + '\n\n'
        + 'Branch: ' + (branchName() || '—') + '\n'
        + 'HEAD: ' + (S.status.head.sha || '—') + '\n'
        + 'Branches: ' + (branches.map((b) => b.name).join(', ') || '—') + '\n'
        + 'Commits đã đọc: ' + S.commits.length + '\n'
        + 'Quyền ghi: ' + (S.canWrite ? 'có' : 'không (chỉ đọc)'),
    });
  }
});

sheet.scrim.addEventListener('click', closeCommitSheet);
sheet.cancel.addEventListener('click', closeCommitSheet);
sheet.close.addEventListener('click', closeCommitSheet);
sheet.submit.addEventListener('click', submitCommit);

AG.onBack(() => {
  if (!sheet.root.hidden) { closeCommitSheet(); return true; }
  if (S.view !== 'main') { goBack(); return true; }
  return false;
});

AG.on('resume', () => {
  if (S.view === 'main' && S.repo) refresh();
});

/* ---------- boot ---------- */

window.__gitview = {
  S, Git, refresh,
  actions: { stagePaths, unstagePaths, discardPath, openCommitSheet, closeCommitSheet, submitCommit },
};

(async () => {
  if (!S.repo) {
    const found = await detectRepo();
    if (found) {
      S.repo = found;
      AG.storage.set('repo', found);
    }
  }
  if (!S.repo) { render(); return; }
  await refresh();
})();

#!/usr/bin/env node
/*
 * Community mini apps: apps that stay in their developer's GitHub repository. This repository only lists them in
 * antigem-mini-apps.json, pinned to the commit a maintainer reviewed, with the package's SHA-256 and the developer's
 * key fingerprint. AntiGem downloads the package from the developer's repository at that commit and refuses it when
 * the hash or the key differs, so nothing can change after the review.
 *
 * A community app is one file, community/<id>.json:
 *
 *   {
 *     "id": "com.yourname.yourapp",
 *     "owner": "your-github-name",
 *     "repo": "your-github-name/your-repo",
 *     "commit": "the full 40-character commit to publish",
 *     "package": "path/to/your-app.agapp",       (signed with: node tools/agapp.mjs sign <folder> --key you.agkey)
 *     "icon": "path/to/icon.png"                 (optional: png, jpg, webp or svg, at most 1 MB)
 *   }
 *
 *   node tools/community.mjs --check      a pull request: check the community files it adds, changes or removes
 *                                         (outside a pull request: check every community file)
 *   node tools/community.mjs --publish    add the community apps to antigem-mini-apps.json (after agapp.mjs publish)
 *
 * Rules, checked on every pull request (a maintainer then reviews the app at that commit and merges):
 * - The GitHub user who adds community/<id>.json owns it. Only they can change or remove it; "owner" never changes.
 * - A pull request from outside the AntiGem team may only touch community files its author owns, nothing else.
 * - An id is used once, by an official app or a community one; the file name is the id.
 * - "repo" is under the owner's account, or an organization the owner is a public member of.
 * - The package is signed with the developer's own key (never the official one). An update keeps that key (phones only
 *   update an app to a package from the same developer) and raises the version.
 *
 * Node 18+, nothing to install. GITHUB_TOKEN (when set) is used for GitHub API calls.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { verifyPackage, sha256, shortFingerprint, Fail, INDEX } from './agapp.mjs';

let ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KIND = 'mini app';
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
const REPO = /^([A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38})\/([A-Za-z0-9._-]{1,100})$/;
const COMMIT = /^[0-9a-f]{40}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const FIELDS = ['id', 'owner', 'repo', 'commit', 'package', 'icon'];
const REQUIRED = ['id', 'owner', 'repo', 'commit', 'package'];
const TEAM = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const MAX_PACKAGE = 64 << 20;
const MAX_ICON = 1 << 20;
const ICON_TYPES = new Set(['png', 'jpg', 'jpeg', 'webp', 'svg']);

const err = (msg) => new Fail(msg);

// ------------------------------------------------------------------------------------------------ GitHub

async function request(url, limit, accept) {
  const headers = { 'User-Agent': 'antigem-community-check' };
  if (accept) headers.Accept = accept;
  if (process.env.GITHUB_TOKEN && url.startsWith('https://api.github.com/')) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  let last = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(60000) });
      if ([404, 409, 422].includes(r.status)) throw err(`not found: ${url}`);
      if (r.ok) {
        if (Number(r.headers.get('content-length') || 0) > limit) throw err(`${url} is larger than ${limit >> 20} MB`);
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.length > limit) throw err(`${url} is larger than ${limit >> 20} MB`);
        return buf;
      }
      last = `HTTP ${r.status}`;
    } catch (e) {
      if (e instanceof Fail) throw e;
      last = e.message;
    }
    await new Promise((res) => setTimeout(res, 1000 + attempt * 2000));
  }
  throw err(`could not read ${url} (${last})`);
}

const api = async (p) => JSON.parse((await request(`https://api.github.com/${p}`, 32 << 20, 'application/vnd.github+json')).toString('utf8'));
const rawUrl = (repo, commit, p) => `https://raw.githubusercontent.com/${repo}/${commit}/${p.split('/').map(encodeURIComponent).join('/')}`;

async function publicMember(org, user) {
  try { await request(`https://api.github.com/orgs/${org}/public_members/${user}`, 1024); return true; } catch { return false; }
}

async function commitDate(repo, commit) {
  try {
    const c = await api(`repos/${repo}/commits/${commit}`);
    return c?.commit?.committer?.date || '';
  } catch {
    throw err(`commit ${commit} is not in https://github.com/${repo} (push it there first)`);
  }
}

// ------------------------------------------------------------------------------------------------ files and git

const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' });
function gitShow(ref, rel) {
  const r = spawnSync('git', ['show', `${ref}:${rel}`], { cwd: ROOT, encoding: 'utf8' });
  return r.status === 0 ? r.stdout : null;
}

const safePath = (p) => typeof p === 'string' && p.length > 0 && p.length <= 300 && !p.includes('\\') && !p.startsWith('/') &&
  p.split('/').every((s) => s && s !== '.' && s !== '..');

function parseEntry(text, rel) {
  let d;
  try { d = JSON.parse(text); } catch (e) { throw err(`${rel} is not valid JSON: ${e.message}`); }
  if (!d || typeof d !== 'object' || Array.isArray(d)) throw err(`${rel} must be a JSON object`);
  const extra = Object.keys(d).filter((k) => !FIELDS.includes(k));
  if (extra.length) throw err(`${rel}: unknown field(s) ${extra.join(', ')} (allowed: ${FIELDS.join(', ')})`);
  for (const k of REQUIRED) if (typeof d[k] !== 'string') throw err(`${rel}: "${k}" is required (text)`);
  if (d.icon !== undefined && typeof d.icon !== 'string') throw err(`${rel}: "icon" must be a path (text)`);
  if (!ID.test(d.id)) throw err(`${rel}: id must be 1-100 letters, digits, ".", "-" or "_", starting with a letter or digit (like com.you.app)`);
  if (path.basename(rel) !== `${d.id}.json`) throw err(`${rel}: the file must be named after the id (community/${d.id}.json)`);
  if (!LOGIN.test(d.owner)) throw err(`${rel}: owner must be a GitHub user name`);
  if (!REPO.test(d.repo)) throw err(`${rel}: repo must look like owner/name`);
  if (!COMMIT.test(d.commit)) throw err(`${rel}: commit must be the full 40-character commit id (lowercase), not a branch or tag`);
  if (!safePath(d.package) || !d.package.endsWith('.agapp')) throw err(`${rel}: package must be the path of a .agapp file in the repository`);
  if (d.icon && !safePath(d.icon)) throw err(`${rel}: icon must be a path in the repository`);
  return d;
}

// ------------------------------------------------------------------------------------------------ the app

function readIndex() {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, INDEX), 'utf8')); } catch { return { apps: [] }; }
}

/** The official apps: the folders in apps/ and the non-community entries of the catalog. */
function official() {
  const index = readIndex();
  const ids = new Set((index.apps || []).filter((a) => !a.community).map((a) => a.id));
  const keys = new Set((index.apps || []).filter((a) => !a.community).map((a) => a.fingerprint));
  const apps = path.join(ROOT, 'apps');
  for (const f of fs.existsSync(apps) ? fs.readdirSync(apps) : []) {
    try { ids.add(JSON.parse(fs.readFileSync(path.join(apps, f, 'manifest.json'), 'utf8')).id); } catch { /* not an app folder */ }
  }
  return { ids, keys };
}

async function readPackage(d) {
  const buf = await request(rawUrl(d.repo, d.commit, d.package), MAX_PACKAGE);
  try {
    return { buf, ...verifyPackage(buf, d.package) };
  } catch (e) {
    throw err(`${d.package}: ${e.message}`);
  }
}

async function build(d, officialKeys) {
  const date = await commitDate(d.repo, d.commit);
  const p = await readPackage(d);
  const notes = [];
  if (p.info.id !== d.id) throw err(`the package's id is "${p.info.id}": it must be "${d.id}", the id of this listing`);
  if (officialKeys.has(p.fingerprint)) throw err('the package is signed with the official AntiGem key: sign it with your own key');
  const m = p.manifest;
  const name = String(m.name || '').trim();
  if (!name) throw err('the manifest has no "name"');
  if (!String(m.description || '').trim()) notes.push('the manifest has no "description": the store shows none');
  let icon;
  if (d.icon) {
    const ext = d.icon.split('.').pop().toLowerCase();
    if (!ICON_TYPES.has(ext)) throw err(`icon ${d.icon} must be a png, jpg, webp or svg file`);
    await request(rawUrl(d.repo, d.commit, d.icon), MAX_ICON);
    icon = rawUrl(d.repo, d.commit, d.icon);
  }
  notes.push(`signed by ${p.cert.developer} ${shortFingerprint(p.spki)} · ${Object.keys(p.info.files).length} files`);
  notes.push(`asks for: ${Object.keys(m.permissions || {}).join(', ') || 'nothing'}`);
  const entry = {
    id: d.id, name, version: p.info.version, version_code: p.info.versionCode, description: String(m.description || ''),
    ...(icon ? { icon } : {}),
    package: rawUrl(d.repo, d.commit, d.package), sha256: sha256(p.buf), size: p.buf.length,
    developer: p.cert.developer, fingerprint: p.fingerprint, permissions: m.permissions ?? {},
    ...(m.shared_id ? { shared_id: m.shared_id } : {}),
    updated: date, community: true, owner: d.owner,
    source: `https://github.com/${d.repo}/tree/${d.commit}`, source_repo: d.repo, source_commit: d.commit,
    source_package: d.package, ...(d.icon ? { source_icon: d.icon } : {}),
  };
  return { entry, notes };
}

// ------------------------------------------------------------------------------------------------ the rules

class Report {
  constructor() { this.lines = []; this.errors = 0; }
  error(what, msg) { this.errors++; this.lines.push(`- ❌ **${what}**: ${msg}`); console.log(`ERROR   ${what}: ${msg}`); }
  ok(what, msg) { this.lines.push(`- ✅ **${what}**: ${msg}`); console.log(`ok      ${what}: ${msg}`); }
  note(msg) { this.lines.push(`    - ${msg}`); console.log(`          ${msg}`); }
  write(title) {
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## ${title}\n\n${this.lines.join('\n') || 'Nothing to check.'}\n\n`);
  }
}

function pullRequest() {
  if (!['pull_request', 'pull_request_target'].includes(process.env.GITHUB_EVENT_NAME) || !process.env.GITHUB_EVENT_PATH) return null;
  const pr = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')).pull_request;
  return { author: pr.user.login, team: TEAM.has(pr.author_association), base: pr.base.sha };
}

const same = (a, b) => a.toLowerCase() === b.toLowerCase();

async function checkItem(rep, rel, neu, old, pr, off, taken) {
  if (!neu) {
    if (pr && !pr.team && old && !same(old.owner, pr.author)) rep.error(rel, `only @${old.owner}, who owns it, can remove it`);
    else rep.ok(rel, 'removed from the list');
    return;
  }
  if (pr && !pr.team) {
    if (!old && !same(neu.owner, pr.author)) return rep.error(rel, `"owner" must be you (@${pr.author}): the GitHub user who adds a listing owns it`);
    if (old && !same(old.owner, pr.author)) return rep.error(rel, `only @${old.owner}, who owns it, can change it`);
  }
  if (old && neu.owner !== old.owner) return rep.error(rel, `"owner" can't change (it is @${old.owner})`);
  if (!old && off.ids.has(neu.id)) return rep.error(rel, `the id "${neu.id}" is an official ${KIND}: choose another id`);
  if (!old && taken.has(neu.id.toLowerCase())) return rep.error(rel, `the id "${neu.id}" is already listed: choose another id`);
  const repoOwner = neu.repo.split('/')[0];
  if (!same(repoOwner, neu.owner) && !(pr && pr.team) && !(await publicMember(repoOwner, neu.owner)))
    return rep.error(rel, `${neu.repo} is not under @${neu.owner} (or an organization @${neu.owner} is a public member of)`);
  let built;
  try { built = await build(neu, off.keys); } catch (e) { return rep.error(rel, e.message); }
  const { entry, notes } = built;
  if (old && old.commit === neu.commit && old.repo === neu.repo && old.package === neu.package && old.icon === neu.icon)
    return rep.ok(rel, `${entry.name} ${entry.version} (same commit as before)`);
  if (old) {
    try {
      const before = await readPackage(old);
      if (before.fingerprint !== entry.fingerprint)
        return rep.error(rel, `signed with another key than the listed version (${shortFingerprint(before.spki)}): phones that installed it can't update to it`);
      if (entry.version_code <= before.info.versionCode)
        return rep.error(rel, `version ${entry.version} (code ${entry.version_code}) must be higher than the listed ${before.info.version} (code ${before.info.versionCode})`);
    } catch { /* the listed package can't be read any more: nothing to compare */ }
  }
  rep.ok(rel, `${entry.name} ${entry.version} by @${neu.owner} · [code at ${neu.commit.slice(0, 12)}](https://github.com/${neu.repo}/tree/${neu.commit}) · ${(entry.size / 1024).toFixed(1)} KB`);
  if (old && old.repo === neu.repo) rep.note(`changes since the listed version: https://github.com/${neu.repo}/compare/${old.commit}...${neu.commit}`);
  for (const n of notes) rep.note(n);
}

const LISTING = /^community\/[^/]+\.json$/;

async function check(pr) {
  const rep = new Report();
  const off = official();
  const dir = path.join(ROOT, 'community');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')) : [];
  if (pr) {
    const changed = git('diff', '--name-status', '--no-renames', `${pr.base}...HEAD`).split('\n').filter(Boolean).map((l) => l.split('\t'));
    const listings = changed.filter(([, p]) => LISTING.test(p));
    if (!pr.team) {
      for (const [, p] of changed.filter(([, p]) => !LISTING.test(p))) {
        if (p === INDEX || p.startsWith('dist/')) rep.error(p, `${p} is written after the merge: leave it out of the pull request`);
        else if (listings.length) rep.error(p, `a pull request that lists a ${KIND} may only add or change community/<id>.json files: send other changes separately`);
      }
    }
    for (const [status, rel] of listings) {
      const oldText = gitShow(pr.base, rel);
      let old = null;
      try { old = oldText !== null ? parseEntry(oldText, rel) : null; } catch { old = null; }
      let neu = null;
      if (status !== 'D') {
        try { neu = parseEntry(fs.readFileSync(path.join(ROOT, rel), 'utf8'), rel); } catch (e) { rep.error(rel, e.message); continue; }
      }
      const taken = new Set(files.filter((f) => `community/${f}` !== rel).map((f) => f.slice(0, -5).toLowerCase()));
      await checkItem(rep, rel, neu, old, pr, off, taken);
    }
  } else {
    for (const f of files.sort()) {
      const rel = `community/${f}`;
      let neu;
      try { neu = parseEntry(fs.readFileSync(path.join(ROOT, rel), 'utf8'), rel); } catch (e) { rep.error(rel, e.message); continue; }
      await checkItem(rep, rel, neu, null, null, off, new Set());
    }
  }
  rep.write(`Community ${KIND}s`);
  if (rep.errors) console.log(`${rep.errors} problem(s)`);
  return rep.errors ? 1 : 0;
}

/** The catalog's official apps (from agapp.mjs publish) plus every community app. A listing whose repo, commit and
 * files are unchanged keeps its published entry (it was checked when it was merged). */
async function publish() {
  const rep = new Report();
  const index = readIndex();
  const off = official();
  const previous = new Map((index.apps || []).filter((a) => a.community).map((a) => [a.id, a]));
  const apps = (index.apps || []).filter((a) => !a.community);
  const dir = path.join(ROOT, 'community');
  for (const f of (fs.existsSync(dir) ? fs.readdirSync(dir) : []).filter((f) => f.endsWith('.json')).sort()) {
    const rel = `community/${f}`;
    let d;
    try { d = parseEntry(fs.readFileSync(path.join(ROOT, rel), 'utf8'), rel); } catch (e) { rep.error(rel, e.message); continue; }
    if (off.ids.has(d.id)) { rep.error(rel, `the id "${d.id}" is an official ${KIND}: not published`); continue; }
    const prev = previous.get(d.id);
    if (prev && prev.owner === d.owner && prev.source_repo === d.repo && prev.source_commit === d.commit && prev.source_package === d.package && (prev.source_icon || undefined) === (d.icon || undefined)) {
      apps.push(prev);
      continue;
    }
    try {
      const { entry } = await build(d, off.keys);
      apps.push(entry);
      rep.ok(rel, `${entry.name} ${entry.version}`);
    } catch (e) {
      rep.error(rel, `not published: ${e.message}`);
      if (prev) apps.push(prev);
    }
  }
  const out = { name: index.name || 'AntiGem mini apps', format: 1, generated: index.generated || new Date().toISOString(), apps };
  fs.writeFileSync(path.join(ROOT, INDEX), JSON.stringify(out, null, 2) + '\n');
  console.log(`${INDEX}: ${apps.length} apps (${apps.filter((a) => a.community).length} community)`);
  rep.write(`Published community ${KIND}s`);
  return rep.errors ? 1 : 0;
}

const argv = process.argv.slice(2);
if (argv.includes('--root')) ROOT = path.resolve(argv[argv.indexOf('--root') + 1]);
try {
  if (argv.includes('--publish')) process.exitCode = await publish();
  else if (argv.includes('--check')) process.exitCode = await check(pullRequest());
  else { console.log('node tools/community.mjs --check | --publish   (see the top of this file)'); process.exitCode = 2; }
} catch (e) {
  console.error(`community: ${e instanceof Fail ? e.message : e.stack || e}`);
  process.exitCode = 1;
}

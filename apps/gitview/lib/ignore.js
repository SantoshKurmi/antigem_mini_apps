// Minimal .gitignore matcher: *, ?, **, leading /, trailing /, ! negation.

function globToRegex(glob) {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') { i++; out += '(?:.*/)?'; }
        else out += '.*';
      } else {
        out += '[^/]*';
      }
    } else if (c === '?') {
      out += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(c)) {
      out += '\\' + c;
    } else {
      out += c;
    }
  }
  return new RegExp('^' + out + '$');
}

export function parseGitignore(text) {
  const rules = [];
  for (let line of text.split('\n')) {
    line = line.replace(/\r$/, '').trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('\\#') || line.startsWith('\\!')) line = line.slice(1);
    let neg = false;
    if (line.startsWith('!')) { neg = true; line = line.slice(1); }
    if (!line) continue;
    let dirOnly = false;
    if (line.endsWith('/')) { dirOnly = true; line = line.slice(0, -1); }
    let anchored = false;
    if (line.startsWith('/')) { anchored = true; line = line.slice(1); }
    else if (line.includes('/')) anchored = true;
    rules.push({ neg, dirOnly, anchored, re: globToRegex(line) });
  }
  return rules;
}

export class IgnoreChain {
  constructor() { this.groups = []; }

  push(base, rules) { this.groups.push({ base, rules }); }

  pop() { this.groups.pop(); }

  isIgnored(relPath, isDir) {
    let ignored = false;
    for (const g of this.groups) {
      let sub;
      if (g.base) {
        if (!relPath.startsWith(g.base + '/')) continue;
        sub = relPath.slice(g.base.length + 1);
      } else {
        sub = relPath;
      }
      const baseName = sub.slice(sub.lastIndexOf('/') + 1);
      for (const r of g.rules) {
        if (r.dirOnly && !isDir) continue;
        const target = r.anchored ? sub : baseName;
        if (r.re.test(target)) ignored = !r.neg;
      }
    }
    return ignored;
  }
}

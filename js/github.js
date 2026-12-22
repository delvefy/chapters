/**
 * github.js — thin client for the GitHub REST API (contents endpoints).
 *
 * All requests go straight from the browser to api.github.com, authenticated
 * with a fine-grained Personal Access Token supplied by the user. No backend.
 *
 * Also home to the UTF-8-safe base64 helpers: the contents API speaks base64,
 * and naive atob/btoa corrupts anything outside Latin-1 (accents, em-dashes,
 * curly quotes, emoji — i.e. every real book).
 */

const API_ROOT = 'https://api.github.com';

/* ---------------------------------------------------------------- *
 * UTF-8 <-> base64
 * ---------------------------------------------------------------- */

/** Encode a JS string to base64 via real UTF-8 bytes. */
export function encodeB64Utf8(text) {
  const bytes = new TextEncoder().encode(text);
  // Build a binary string in chunks — spreading a huge array into
  // String.fromCharCode blows the argument limit on large files.
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

/** Decode base64 (as returned by GitHub, possibly with newlines) to a UTF-8 string. */
export function decodeB64Utf8(b64) {
  const bin = atob(b64.replace(/\s/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder('utf-8').decode(bytes);
}

/* ---------------------------------------------------------------- *
 * Errors
 * ---------------------------------------------------------------- */

/**
 * Error with a `kind` the UI can branch on:
 *   'offline' | 'auth' | 'not-found' | 'rate-limit' | 'conflict' | 'forbidden' | 'api'
 */
export class GitHubError extends Error {
  constructor(message, kind, status = 0) {
    super(message);
    this.name = 'GitHubError';
    this.kind = kind;
    this.status = status;
  }
}

/* ---------------------------------------------------------------- *
 * Core request helper
 * ---------------------------------------------------------------- */

async function api(token, path, options = {}) {
  let res;
  try {
    res = await fetch(API_ROOT + path, {
      ...options,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        ...options.headers,
      },
    });
  } catch {
    throw new GitHubError(
      'Could not reach GitHub — you appear to be offline.',
      'offline'
    );
  }
  if (res.ok) return res;

  // Try to surface GitHub's own message alongside our friendly one.
  let apiMsg = '';
  try { apiMsg = (await res.json()).message || ''; } catch { /* not JSON */ }

  switch (res.status) {
    case 401:
      throw new GitHubError(
        'GitHub rejected the token (401). It may have expired or been revoked — check Settings → Developer settings → Tokens.',
        'auth', 401
      );
    case 404:
      throw new GitHubError(
        'Not found (404). Check the owner, repo and branch names — and note that fine-grained tokens must be granted access to this specific repo.',
        'not-found', 404
      );
    case 409:
      throw new GitHubError(
        'The file changed on GitHub since you opened it (409).',
        'conflict', 409
      );
    case 403:
    case 429: {
      if (res.headers.get('x-ratelimit-remaining') === '0') {
        const reset = Number(res.headers.get('x-ratelimit-reset')) * 1000;
        const when = reset
          ? new Date(reset).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
          : 'later';
        throw new GitHubError(
          `GitHub API rate limit reached. Try again after ${when}.`,
          'rate-limit', res.status
        );
      }
      throw new GitHubError(
        `GitHub refused the request (403)${apiMsg ? `: ${apiMsg}` : ''}. Does the token have “Contents: Read and write” on this repo?`,
        'forbidden', 403
      );
    }
    case 422:
      // A PUT with a missing/stale sha for an existing file comes back 422.
      if (/sha/i.test(apiMsg)) {
        throw new GitHubError(
          'The file changed on GitHub since you opened it.',
          'conflict', 422
        );
      }
      throw new GitHubError(`GitHub could not process the request: ${apiMsg}`, 'api', 422);
    default:
      throw new GitHubError(
        `GitHub API error (${res.status})${apiMsg ? `: ${apiMsg}` : ''}.`,
        'api', res.status
      );
  }
}

/* ---------------------------------------------------------------- *
 * Path helpers
 * ---------------------------------------------------------------- */

/** Strip leading/trailing slashes from the configured folder ("manuscript/" -> "manuscript"). */
export function normalizeFolder(folder) {
  return (folder || '').trim().replace(/^\/+|\/+$/g, '');
}

/** Join a folder path and a file name into a full in-repo path. */
export function joinPath(folder, name) {
  const dir = normalizeFolder(folder);
  return dir ? `${dir}/${name}` : name;
}

/** URL-encode a repo path, segment by segment (keeps the slashes). */
function encodePath(path) {
  return path.split('/').map(encodeURIComponent).join('/');
}

function contentsUrl(cfg, path) {
  return `/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/contents/${encodePath(path)}`;
}

/* ---------------------------------------------------------------- *
 * Operations
 * ---------------------------------------------------------------- */

const repoUrl = (r) => `/repos/${encodeURIComponent(r.owner)}/${encodeURIComponent(r.repo)}`;

/** Check that the token can see the repo; returns its default branch. */
export async function validateRepo(cfg, token) {
  const repo = await (await api(token, repoUrl(cfg))).json();
  return { defaultBranch: repo.default_branch || 'main' };
}

/**
 * Work out which repos a token was made for: [{ owner, repo }], newest first.
 *
 * /user/repos also lists public repos a fine-grained token was NOT granted.
 * Listing collaborators needs a real grant, so it's used to filter those out.
 */
export async function findRepos(token) {
  const PER_PAGE = 100;
  const all = [];
  for (let page = 1; ; page++) {
    const res = await api(token, `/user/repos?sort=pushed&per_page=${PER_PAGE}&page=${page}`);
    const batch = await res.json();
    all.push(...batch);
    if (batch.length < PER_PAGE) break;
  }

  const writable = all
    .filter((r) => r.permissions?.push && !r.archived)
    .map((r) => ({ owner: r.owner.login, repo: r.name, isPrivate: r.private }));
  const strip = (list) => list.map(({ owner, repo }) => ({ owner, repo }));

  // Classic tokens aren't scoped to repos; a single match needs no filtering.
  if (!token.startsWith('github_pat_') || writable.length < 2) return strip(writable);

  const granted = [];
  const CONCURRENCY = 10;
  for (let i = 0; i < writable.length; i += CONCURRENCY) {
    const batch = writable.slice(i, i + CONCURRENCY);
    const ok = await Promise.all(batch.map((r) => r.isPrivate || hasGrant(r, token)));
    granted.push(...batch.filter((_, j) => ok[j]));
  }
  // Inconclusive? Let the user pick from everything.
  return strip(granted.length ? granted : writable);
}

async function hasGrant(repo, token) {
  try {
    await api(token, `${repoUrl(repo)}/collaborators?per_page=1`);
    return true;
  } catch (err) {
    if (err.kind === 'forbidden' || err.kind === 'not-found') return false;
    throw err;
  }
}

/**
 * List a folder: its subfolders and its .txt files, each sorted by name.
 * Returns { dirs: [{ name, path }], files: [{ name, path, sha, size }] }.
 * A missing folder is not an error — it just means no chapters yet
 * (GitHub creates intermediate folders on the first commit).
 */
export async function listFolder(cfg, token, folder) {
  const dir = normalizeFolder(folder);
  const url = contentsUrl(cfg, dir) + `?ref=${encodeURIComponent(cfg.branch)}`;
  let res;
  try {
    res = await api(token, url);
  } catch (err) {
    if (err.kind === 'not-found') return { dirs: [], files: [] };
    throw err;
  }
  const entries = await res.json();
  if (!Array.isArray(entries)) {
    throw new GitHubError(
      'The configured folder path points at a file, not a folder.',
      'api'
    );
  }
  const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true });
  return {
    dirs: entries
      .filter((e) => e.type === 'dir')
      .map((e) => ({ name: e.name, path: e.path }))
      .sort(byName),
    files: entries
      .filter((e) => e.type === 'file' && e.name.toLowerCase().endsWith('.txt'))
      .map((e) => ({ name: e.name, path: e.path, sha: e.sha, size: e.size }))
      .sort(byName),
  };
}

/**
 * Fetch a chapter's text and current blob sha.
 * Files over ~1 MB come back without inline content; fall back to the
 * raw media type for those (sha is present in the JSON either way).
 */
export async function getFile(cfg, token, path) {
  const url = contentsUrl(cfg, path) + `?ref=${encodeURIComponent(cfg.branch)}`;
  const meta = await (await api(token, url)).json();
  if (meta.encoding === 'base64' && typeof meta.content === 'string') {
    return { content: decodeB64Utf8(meta.content), sha: meta.sha };
  }
  const raw = await api(token, url, {
    headers: { Accept: 'application/vnd.github.raw+json' },
  });
  return { content: await raw.text(), sha: meta.sha };
}

/**
 * Create or update a chapter. Pass the sha from getFile when updating;
 * omit it when creating. Throws GitHubError kind 'conflict' if the sha
 * is stale (someone changed the file on GitHub in the meantime).
 * Returns the new blob sha.
 */
export async function putFile(cfg, token, path, content, message, sha) {
  const body = {
    message,
    content: encodeB64Utf8(content),
    branch: cfg.branch,
  };
  if (sha) body.sha = sha;
  const res = await api(token, contentsUrl(cfg, path), {
    method: 'PUT',
    body: JSON.stringify(body),
  });
  const json = await res.json();
  return { sha: json.content.sha };
}

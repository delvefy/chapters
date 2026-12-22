/**
 * setup.js — the first-run / settings screen. Only the API key is needed:
 * the repo and branch are looked up from it (Advanced fields override).
 */

import * as gh from './github.js';
import { settings, token, isConfigured } from './storage.js';
import { toast } from './ui.js';

let onSavedCallback = () => {};

const el = (id) => document.getElementById(id);

/** True in an iPhone/iPad browser tab, false once launched from the home screen. */
function canInstallOnIos() {
  const ios =
    /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    // iPadOS identifies as a Mac by default.
    (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  return ios && !navigator.standalone && !matchMedia('(display-mode: standalone)').matches;
}

export function initSetup({ onSaved }) {
  onSavedCallback = onSaved;

  el('setup-form').addEventListener('submit', onSubmit);
  // Choices offered for one key don't apply to another.
  el('setup-token').addEventListener('input', hidePicker);
  el('setup-cancel').addEventListener('click', () => {
    el('setup-screen').hidden = true;
    el('app-screen').hidden = false;
  });

  // Password-style token field with a show/hide toggle.
  el('token-toggle').addEventListener('click', () => {
    const input = el('setup-token');
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    el('token-toggle').textContent = show ? 'Hide' : 'Show';
  });
}

/**
 * Show the setup screen. When already configured it acts as a settings
 * screen: fields are prefilled and a Cancel button appears.
 */
export function showSetup() {
  const saved = savedFields();
  el('setup-token').value = token.get() || '';
  el('setup-repo').value = saved.repo;
  el('setup-branch').value = saved.branch;
  el('setup-folder').value = saved.folder;
  el('setup-advanced').open = false;
  hidePicker();

  const configured = isConfigured();
  el('setup-cancel').hidden = !configured;
  el('setup-heading').textContent = configured ? 'Settings' : 'Welcome to Chapters';
  el('setup-intro').hidden = configured;
  el('ios-install').hidden = !canInstallOnIos();
  el('ios-install-drafts').hidden = !configured;

  el('app-screen').hidden = true;
  el('setup-screen').hidden = false;
}

const slug = (r) => `${r.owner}/${r.repo}`;

/** Saved settings as they appear in the Advanced fields. */
function savedFields() {
  const s = settings.get();
  return {
    repo: s?.owner && s?.repo ? slug(s) : '',
    branch: s?.branch || '',
    folder: s?.folder || '',
  };
}

/** Accepts "owner/name" or a github.com URL; null if it's neither. */
function parseRepo(text) {
  const m = text.match(/^(?:https?:\/\/github\.com\/)?([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i);
  return m && { owner: m[1], repo: m[2] };
}

function hidePicker() {
  el('repo-picker').hidden = true;
  el('setup-repo-select').replaceChildren();
}

function showPicker(repos) {
  el('setup-repo-select').replaceChildren(
    new Option('Choose a repo…', ''),
    ...repos.map((r) => new Option(slug(r)))
  );
  el('repo-picker').hidden = false;
  el('setup-repo-select').focus();
}

/** Pick the repo: explicit choice first, otherwise ask GitHub. Null = need user input. */
async function resolveRepo(tok, saved) {
  const picked = el('setup-repo-select').value;
  if (picked) return parseRepo(picked);

  const typed = el('setup-repo').value.trim();
  const keyChanged = tok !== token.get();
  if (typed && (typed !== saved.repo || !keyChanged)) {
    const repo = parseRepo(typed);
    if (!repo) toast('Enter the repository as owner/name.');
    return repo;
  }

  const repos = await gh.findRepos(tok);
  // A renewed key usually still points at the same book.
  const same = repos.find((r) => slug(r) === saved.repo);
  if (same) return same;
  if (repos.length === 1) return repos[0];

  if (repos.length > 1) {
    showPicker(repos);
    toast('This key opens several repos — pick one.');
  } else {
    el('setup-advanced').open = true;
    toast('No writable repo found for this key. Check its access, or enter the repo under Advanced.', { duration: 7000 });
  }
  return null;
}

async function onSubmit(e) {
  e.preventDefault();

  const tok = el('setup-token').value.trim();
  const saved = savedFields();
  const typedBranch = el('setup-branch').value.trim();
  const typedFolder = el('setup-folder').value.trim();

  const btn = el('setup-save');
  btn.disabled = true;
  btn.textContent = 'Checking…';
  try {
    const repo = await resolveRepo(tok, saved);
    if (!repo) return;

    // Branch and folder left over from another repo don't apply to this one.
    const moved = saved.repo !== '' && slug(repo) !== saved.repo;
    const keep = (value, old) => (moved && value === old ? '' : value);

    // One cheap API call to confirm the token can at least see the repo.
    // (Write access is only exercised on the first commit.)
    const { defaultBranch } = await gh.validateRepo(repo, tok);
    save({
      ...repo,
      branch: keep(typedBranch, saved.branch) || defaultBranch,
      folder: gh.normalizeFolder(keep(typedFolder, saved.folder)),
    }, tok);
    toast(`Connected to ${slug(repo)} ✓`);
  } catch (err) {
    const known = parseRepo(el('setup-repo').value.trim());
    if (err.kind === 'offline' && known) {
      // Can't validate offline — save anyway so writing can start.
      save({
        ...known,
        branch: typedBranch || 'main',
        folder: gh.normalizeFolder(typedFolder),
      }, tok);
      toast('Saved without validation — you appear to be offline.');
    } else if (err.kind === 'offline') {
      toast('You appear to be offline. Connect once so the app can find your repo.');
    } else {
      toast(err.message, { duration: 7000 });
    }
  } finally {
    btn.disabled = false;
    btn.textContent = 'Save & connect';
  }
}

function save(cfg, tok) {
  settings.set(cfg);
  token.set(tok);
  el('setup-screen').hidden = true;
  onSavedCallback();
}

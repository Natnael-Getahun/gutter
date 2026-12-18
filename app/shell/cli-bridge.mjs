// Local CLI bridge for Settings → Sync & accounts.
//
// The browser cannot run `gh` or `hf` itself.  This module runs only on the
// local loopback server and exposes a very small, strictly scoped surface:
//   - check whether the two CLIs are installed and signed in (no repo/dataset
//     listing or search is ever performed);
//   - read the CLI's own token for the configured provider so the app can seal
//     it with the passphrase exactly like a pasted token;
//   - open a terminal running the CLI's own sign-in flow when asked;
//   - for exactly the one GitHub repository and one Hugging Face dataset the
//     reader typed, check whether they exist, create them privately when
//     missing, and report whether they already carry Gutter data so the app
//     knows whether this is a recovery or a brand-new sync.
//
// Safety boundary: every GitHub/Hugging Face request below is built from the
// validated owner/repo (or owner/dataset) identifiers.  There are no list,
// search, account-repository or cross-remote calls.  Tokens stay in memory on
// the server and in the browser's sealed token store; they are never printed.

import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const GH_API = 'https://api.github.com';
const HF_API = 'https://huggingface.co';
const COMPONENT = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,97}[A-Za-z0-9])?$/;

function coded(code, message, extra) {
  const error = new Error(message || code);
  error.name = 'CliBridgeError';
  error.code = code;
  if (extra) Object.assign(error, extra);
  return error;
}

function redact(text) {
  return String(text == null ? '' : text)
    .replace(/gh[pousr]_[A-Za-z0-9_]+/g, '[token]')
    .replace(/github_pat_[A-Za-z0-9_]+/g, '[token]')
    .replace(/hf_[A-Za-z0-9_.-]+/g, '[token]')
    .replace(/\s+/g, ' ')
    .trim();
}

function brief(runResult) {
  const text = [runResult && runResult.stderr, runResult && runResult.stdout]
    .map((v) => String(v || '').trim())
    .filter(Boolean)
    .join(' ');
  const clean = redact(text);
  return clean ? clean.slice(-180) : 'the command did not complete';
}

/** Validate a strict `owner/name` identifier (one slash, safe characters). */
export function validRemoteName(value) {
  const text = String(value == null ? '' : value).trim();
  if (!text || text.length > 201) return false;
  const parts = text.split('/');
  if (parts.length !== 2) return false;
  for (const part of parts) {
    if (!COMPONENT.test(part)) return false;
    if (part.includes('..')) return false;
  }
  return true;
}

function run(cmd, args, { timeout = 20000 } = {}) {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { timeout, maxBuffer: 1024 * 1024, env: process.env },
      (error, stdout, stderr) => {
        const missing = Boolean(
          error && (error.code === 'ENOENT' || /ENOENT|not found/i.test(String(error.message || '')))
        );
        resolve({
          ok: !error,
          missing,
          code: error && typeof error.code === 'number' ? error.code : error ? 1 : 0,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
        });
      }
    );
  });
}

async function githubToken() {
  const r = await run('gh', ['auth', 'token'], { timeout: 12000 });
  if (r.missing) throw coded('CLI_MISSING', 'GitHub CLI (gh) is not installed on this computer.', { provider: 'github' });
  const lines = r.stdout.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  const token = lines.length ? lines[lines.length - 1] : '';
  if (!r.ok || !token || /\s/.test(token)) {
    throw coded('CLI_AUTH', 'GitHub CLI is not signed in. Open the authorization terminal or run gh auth login.', { provider: 'github' });
  }
  return token;
}

async function hfToken() {
  const r = await run('hf', ['auth', 'token'], { timeout: 12000 });
  if (r.missing) throw coded('CLI_MISSING', 'Hugging Face CLI (hf) is not installed on this computer.', { provider: 'huggingface' });
  const lines = r.stdout.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  const token = [...lines].reverse().find((line) => /^hf_[A-Za-z0-9_.-]+$/.test(line)) || '';
  if (!r.ok || !token) {
    throw coded('CLI_AUTH', 'Hugging Face CLI is not signed in. Open the authorization terminal or run hf auth login.', { provider: 'huggingface' });
  }
  return token;
}

export async function cliToken(provider) {
  if (provider === 'github') return githubToken();
  if (provider === 'huggingface') return hfToken();
  throw coded('BAD_PROVIDER', 'Unknown CLI provider.');
}

/** Installed/signed-in status for both CLIs.  No tokens are returned. */
export async function cliStatus() {
  const [ghVersion, hfVersion, ghAuth, hfWho] = await Promise.all([
    run('gh', ['--version'], { timeout: 8000 }),
    run('hf', ['--version'], { timeout: 8000 }),
    run('gh', ['auth', 'status', '--hostname', 'github.com'], { timeout: 12000 }),
    run('hf', ['auth', 'whoami'], { timeout: 12000 }),
  ]);
  const ghInstalled = !ghVersion.missing && ghVersion.ok;
  const hfInstalled = !hfVersion.missing && hfVersion.ok;
  const stripAnsi = (text) => String(text || '').replace(/\x1b\[[0-9;]*m/g, '');
  const ghText = stripAnsi(`${ghAuth.stdout}\n${ghAuth.stderr}`);
  const ghAccountMatch = /(?:Logged in to [^\s]+ account|account)\s+([A-Za-z0-9-]+)/i.exec(ghText);
  const hfText = stripAnsi(`${hfWho.stdout}\n${hfWho.stderr}`);
  let hfAccount = '';
  const hfUser = /(?:^|\s)user\s*[=:]\s*([A-Za-z0-9_.-]+)/i.exec(hfText);
  if (hfUser) hfAccount = hfUser[1];
  else {
    try {
      const parsed = JSON.parse(hfWho.stdout.trim());
      hfAccount = String((parsed && (parsed.name || parsed.user || parsed.username)) || '');
    } catch {
      hfAccount = '';
    }
  }
  return {
    ok: true,
    server: true,
    github: {
      provider: 'github',
      label: 'GitHub CLI (gh)',
      installed: ghInstalled,
      authenticated: ghInstalled && ghAuth.ok,
      account: ghInstalled && ghAuth.ok && ghAccountMatch ? ghAccountMatch[1] : '',
      install: 'Install GitHub CLI from https://cli.github.com/ (for example: sudo pacman -S github-cli).',
      loginCommand: 'gh auth login',
    },
    huggingface: {
      provider: 'huggingface',
      label: 'Hugging Face CLI (hf)',
      installed: hfInstalled,
      authenticated: hfInstalled && hfWho.ok,
      account: hfInstalled && hfWho.ok ? hfAccount : '',
      install: 'Install the Hugging Face CLI: curl -LsSf https://hf.co/cli/install.sh | bash -s',
      loginCommand: 'hf auth login',
    },
  };
}

function hasBinary(name) {
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    try {
      const full = path.join(dir, name);
      fs.accessSync(full, fs.constants.X_OK);
      const st = fs.statSync(full);
      if (st.isFile()) return full;
    } catch {
      /* keep looking */
    }
  }
  return '';
}

function terminalSpec(bin) {
  const name = path.basename(bin);
  if (name === 'gnome-terminal') return { args: ['--', 'sh', '-c'], scriptSeparate: true };
  if (name === 'kitty') return { args: ['sh', '-c'], scriptSeparate: true };
  if (name === 'konsole') return { args: ['-e', 'sh', '-c'], scriptSeparate: true };
  return { args: ['-e', 'sh', '-c'], scriptSeparate: true };
}

/** Open the terminal emulator running the CLI's own sign-in prompt. */
export async function cliAuthorize(provider) {
  if (provider !== 'github' && provider !== 'huggingface') {
    throw coded('BAD_PROVIDER', 'Unknown CLI provider.');
  }
  const status = await cliStatus();
  const info = status[provider];
  if (!info.installed) {
    throw coded('CLI_MISSING', info.install, { provider, install: info.install });
  }
  if (info.authenticated) {
    return { ok: true, already: true, provider, message: `${info.label} is already signed in.` };
  }
  if (!process.env.WAYLAND_DISPLAY && !process.env.DISPLAY) {
    throw coded('NO_DISPLAY', `No desktop display is available to open a terminal. Run this in your terminal: ${info.loginCommand}`, {
      provider,
      command: info.loginCommand,
    });
  }
  const isGh = provider === 'github';
  const login = isGh ? 'gh auth login --web --skip-ssh-key' : 'hf auth login';
  const label = isGh ? 'gh' : 'hf';
  const script = `${login}; status=$?; printf '\\n[Gutter] ${label} sign-in finished (exit %s). You can close this window.\\n' "$status"; read -r _`;
  const preferred = process.env.WAYLAND_DISPLAY
    ? ['foot', 'kitty', 'alacritty', 'x-terminal-emulator', 'gnome-terminal', 'konsole']
    : ['kitty', 'x-terminal-emulator', 'gnome-terminal', 'konsole', 'foot', 'alacritty'];
  for (const name of preferred) {
    const bin = hasBinary(name);
    if (!bin) continue;
    const spec = terminalSpec(bin);
    try {
      const child = spawn(bin, [...spec.args, script], {
        detached: true,
        stdio: 'ignore',
        env: process.env,
      });
      child.on('error', () => {});
      child.unref();
      return {
        ok: true,
        opened: true,
        provider,
        terminal: name,
        command: isGh ? 'gh auth login' : 'hf auth login',
        message: `Opened a terminal for ${label} sign-in. Finish there, then check sign-in again.`,
      };
    } catch {
      /* try the next terminal */
    }
  }
  throw coded('NO_TERMINAL', `No terminal window could be opened. Run this in your terminal: ${info.loginCommand}`, {
    provider,
    command: info.loginCommand,
  });
}

async function apiRequest(url, { method = 'GET', token, body } = {}) {
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: Object.assign(
        {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          'User-Agent': 'Gutter-local-sync',
        },
        body ? { 'Content-Type': 'application/json' } : {}
      ),
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (error) {
    throw coded('NETWORK', 'The network request did not complete. Check your connection and try again.');
  }
  return response;
}

async function ghApi(token, method, repoBase, suffix = '', body) {
  return apiRequest(`${repoBase}${suffix}`, { method, token, body });
}

async function ghFailure(response, action) {
  if (response.status === 401) {
    return coded('AUTH', 'GitHub rejected the CLI sign-in. Run gh auth login and try again.');
  }
  if (response.status === 403) {
    const remaining = response.headers.get('x-ratelimit-remaining');
    if (remaining === '0') {
      return coded('RATE_LIMIT', 'GitHub rate limit reached. Wait a little and try again.');
    }
    return coded('FORBIDDEN', `GitHub refused permission to ${action}. Check that the CLI account can access that repository.`);
  }
  return coded('GH_API', `GitHub could not ${action} (${response.status}). Nothing was changed on this device.`);
}

async function prepareGithub(token, full) {
  const [owner, repo] = full.split('/');
  const base = `${GH_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  let response = await ghApi(token, 'GET', base);
  let existed = true;
  let created = false;
  let initialized = false;
  if (response.status === 404) {
    existed = false;
    const made = await run('gh', ['repo', 'create', full, '--private', '--description', 'Gutter sync'], { timeout: 60000 });
    if (!made.ok) {
      throw coded('CREATE_FAILED', `GitHub repository ${full} could not be created: ${brief(made)}`);
    }
    created = true;
    response = await ghApi(token, 'GET', base);
  }
  if (response.status === 401 || response.status === 403) throw await ghFailure(response, 'read the configured repository');
  if (!response.ok) throw coded('GH_API', `GitHub repository ${full} could not be checked (${response.status}).`);
  let meta;
  try {
    meta = await response.json();
  } catch {
    throw coded('GH_API', `GitHub repository ${full} returned an unreadable response.`);
  }
  let branch = String((meta && meta.default_branch) || 'main');
  let headResponse = await ghApi(token, 'GET', base, `/commits/${encodeURIComponent(branch)}`);
  const emptyHead = headResponse.status === 404 || headResponse.status === 409;
  if (emptyHead) {
    // Existing empty repository (or freshly created): write one small file so
    // the repository has a first commit and a branch the ledger can use.
    // GitHub answers 409 ("Git Repository is empty") for commits/contents on
    // a repository with no commits yet, and 404 on some other endpoints.
    const content = Buffer.from('Gutter sync repository.\n', 'utf8').toString('base64');
    const put = await ghApi(token, 'PUT', base, '/contents/README.md', {
      message: 'gutter: initialise sync repository',
      content,
    });
    if (!put.ok) {
      if (put.status === 401 || put.status === 403) throw await ghFailure(put, 'initialise the configured repository');
      throw coded('CREATE_FAILED', `GitHub repository ${full} could not be initialised (${put.status}).`);
    }
    initialized = true;
    const again = await ghApi(token, 'GET', base);
    if (again.ok) {
      try {
        meta = await again.json();
        branch = String((meta && meta.default_branch) || branch);
      } catch {
        /* keep branch */
      }
    }
    headResponse = await ghApi(token, 'GET', base, `/commits/${encodeURIComponent(branch)}`);
    if (headResponse.status === 404 || headResponse.status === 409) {
      throw coded('CREATE_FAILED', `GitHub repository ${full} could not be initialised with a first commit.`);
    }
  }
  if (branch !== 'main') {
    if (created || initialized) {
      const commitResponse = await ghApi(token, 'GET', base, `/commits/${encodeURIComponent(branch)}`);
      let sha = '';
      if (commitResponse.ok) {
        try {
          const commitBody = await commitResponse.json();
          sha = String((commitBody && commitBody.sha) || '');
        } catch {
          sha = '';
        }
      }
      if (!sha) throw coded('CREATE_FAILED', `GitHub repository ${full} has no usable first commit.`);
      const ref = await ghApi(token, 'POST', base, '/git/refs', { ref: 'refs/heads/main', sha });
      if (!ref.ok && ref.status !== 422) {
        throw coded('CREATE_FAILED', `GitHub repository ${full} could not get a main branch (${ref.status}).`);
      }
      const patched = await ghApi(token, 'PATCH', base, '', { default_branch: 'main' });
      if (!patched.ok) {
        throw coded('CREATE_FAILED', `Set the default branch of ${full} to main, then try again.`);
      }
      branch = 'main';
    } else {
      throw coded(
        'BRANCH',
        `GitHub repository ${full} has default branch “${branch}”; Gutter sync needs “main”. Change its default branch to main or choose another repository.`
      );
    }
  }
  let hasLedger = false;
  let ledgerFiles = 0;
  const ops = await ghApi(token, 'GET', base, '/contents/ops?ref=main');
  if (ops.status === 200) {
    try {
      const list = await ops.json();
      if (Array.isArray(list)) {
        ledgerFiles = list.length;
        hasLedger = list.length > 0;
      }
    } catch {
      hasLedger = false;
    }
  } else if (ops.status === 401 || ops.status === 403) {
    throw await ghFailure(ops, 'read the configured repository');
  } else if (ops.status !== 404 && ops.status !== 409) {
    throw coded('GH_API', `GitHub repository ${full} could not be checked for Gutter data (${ops.status}).`);
  }
  return {
    repo: full,
    existed,
    created,
    initialized,
    defaultBranch: 'main',
    hasLedger,
    ledgerFiles,
  };
}

async function hfFailure(response, action) {
  if (response.status === 401) {
    return coded('AUTH', 'Hugging Face rejected the CLI sign-in. Run hf auth login and try again.');
  }
  if (response.status === 403) {
    return coded('FORBIDDEN', `Hugging Face refused permission to ${action}. Check that the CLI account can access that dataset.`);
  }
  return coded('HF_API', `Hugging Face could not ${action} (${response.status}). Nothing was changed on this device.`);
}

async function prepareHuggingface(token, full) {
  const [owner, name] = full.split('/');
  const idPath = `${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  const metaUrl = `${HF_API}/api/datasets/${idPath}`;
  let response = await apiRequest(metaUrl, { token });
  let existed = true;
  let created = false;
  if (response.status === 404) {
    existed = false;
    const made = await run(
      'hf',
      ['repos', 'create', full, '--type', 'dataset', '--private', '--exist-ok'],
      { timeout: 60000 }
    );
    if (!made.ok) {
      throw coded('CREATE_FAILED', `Hugging Face dataset ${full} could not be created: ${brief(made)}`);
    }
    created = true;
  } else if (response.status === 401 || response.status === 403) {
    throw await hfFailure(response, 'read the configured dataset');
  } else if (!response.ok) {
    throw coded('HF_API', `Hugging Face dataset ${full} could not be checked (${response.status}).`);
  }
  let hasBooks = false;
  let hasCovers = false;
  let files = 0;
  const tree = await apiRequest(`${HF_API}/api/datasets/${idPath}/tree/main?recursive=true`, { token });
  if (tree.status === 200) {
    try {
      const entries = await tree.json();
      if (Array.isArray(entries)) {
        for (const entry of entries) {
          const p = String((entry && entry.path) || '');
          if (p.startsWith('books/')) hasBooks = true;
          if (p.startsWith('covers/')) hasCovers = true;
          if (p.startsWith('books/') || p.startsWith('covers/')) files += 1;
        }
      }
    } catch {
      /* treat an unreadable tree as empty */
    }
  } else if (tree.status === 401 || tree.status === 403) {
    throw await hfFailure(tree, 'read the configured dataset');
  } else if (tree.status !== 404) {
    throw coded('HF_API', `Hugging Face dataset ${full} could not be checked for Gutter files (${tree.status}).`);
  }
  return {
    dataset: full,
    existed,
    created,
    hasBooks,
    hasCovers,
    hasData: hasBooks || hasCovers,
    files,
  };
}

/** Inspect/create only the two named remotes and classify recovery vs new. */
export async function cliPrepare({ githubRepo, hfDataset } = {}) {
  const ghName = String(githubRepo == null ? '' : githubRepo).trim();
  const hfName = String(hfDataset == null ? '' : hfDataset).trim();
  if (!validRemoteName(ghName)) {
    throw coded('INVALID_REPO', 'Enter the GitHub repository as owner/repo (for example you/gutter-sync).');
  }
  if (!validRemoteName(hfName)) {
    throw coded('INVALID_DATASET', 'Enter the Hugging Face dataset as owner/name (for example you/gutter-books).');
  }
  const tokenResults = await Promise.allSettled([githubToken(), hfToken()]);
  if (tokenResults[0].status === 'rejected') throw tokenResults[0].reason;
  if (tokenResults[1].status === 'rejected') throw tokenResults[1].reason;
  const ghToken = tokenResults[0].value;
  const hfTokenValue = tokenResults[1].value;
  const [github, huggingface] = await Promise.all([
    prepareGithub(ghToken, ghName),
    prepareHuggingface(hfTokenValue, hfName),
  ]);
  const recovery = Boolean(github.hasLedger || huggingface.hasData);
  return {
    ok: true,
    mode: recovery ? 'recovery' : 'new',
    github,
    huggingface,
  };
}

import { copyFileSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

/**
 * Charlie's Elements policy (apps.charlie_control in berlina.yaml, then elements/policy/policy.json; mounted at /elements-policy), which Berlina reads and edits.
 * The parsing below follows Charlie's local/elements-mcp/policy.mjs, so Berlina never writes a file that
 * Charlie would reject (Charlie keeps the previous policy in force if a new one is invalid).
 *
 *   users:          { "ben": "<LibreChat user id>", ... }
 *   folders:        { "BEN": ["ben"], "CASA": ["*"], ... }   "*" = everyone
 *   hidden_names / hidden_folders: shell patterns hidden from everyone, on every path segment
 * Keys starting with "_" are comments for Charlie and are kept as they are.
 */

export class PolicyError extends Error {}

const KEYS = new Set(['users', 'folders', 'hidden_names', 'hidden_folders']);
export const POLICY_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
const USER_ID = /^[a-f0-9]{24}$/;

/** Used when policy.json can't be read: the same secret patterns the file had when Berlina was built. */
export const DEFAULT_HIDDEN = [
  '*password*', '*passwd*', '*contraseña*', '*contrasena*', '*recovery*code*', '*recoverycode*', '*backup*code*',
  'client_secret*', '*secrets.json', '*secrets.yml', '*secrets.yaml', '*.pem', '*.key', '*.p12', '*.pfx', '*.ppk', '*.jks',
  '*.keystore', 'id_rsa*', 'id_dsa*', 'id_ecdsa*', 'id_ed25519*', '.env', '.env.*', '*.env', 'wp-config.php', 'auth.json',
  '.netrc', '.npmrc', '.pgpass', '.my.cnf', '.git-credentials', '*htpasswd*', '*.kdbx', '*.keychain', '*.keychain-db',
  '*.opvault', '*.1pif', '*.1pux', '*.ovpn', 'cookies', 'login data*', 'web data', 'logins.json', 'key3.db', 'key4.db',
  'wallet.dat', '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', 'Keychains', '.password-store', '1Password*',
];

/** macOS housekeeping and Berlina's own folders: never shown, never created by hand. */
export const SYSTEM_NAMES = [
  '.DS_Store', '._*', '.Spotlight-V100', '.fseventsd', '.Trashes', '.TemporaryItems', '.DocumentRevisions-V100*',
  '.com.apple.timemachine.supported', '.HFS+ Private Directory Data*', '.journal', '.journal_info_block',
  '.PKInstallSandboxManager*', 'Icon\r', '.localized', '.berlina-*',
  'lost+found', // ext4's recovery folder at the top of Linux drives (root-only)
];

export interface Policy {
  /** policy name -> LibreChat id */
  users: Map<string, string>;
  /** cleaned folder path -> names (or "*") */
  folders: Map<string, string[]>;
  hidden: string[];
}

/** A folder path from a person or the policy: composed Unicode, no leading or trailing slash. */
export function cleanPolicyPath(value: string): string {
  const text = value.normalize('NFC').trim().replace(/^\/+|\/+$/g, '');
  if (!text) return '';
  if (text.split('/').some((p) => !p || p === '.' || p === '..')) throw new PolicyError(`"${value}" is not a valid folder path.`);
  return text;
}

function stringList(value: unknown, key: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || !v.trim())) {
    throw new PolicyError(`"${key}" must be a list of non-empty strings`);
  }
  return value.map((v: string) => v.normalize('NFC').trim());
}

export function parsePolicy(text: string): Policy {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new PolicyError(`not valid JSON (${(err as Error).message})`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new PolicyError('the policy must be a JSON object');
  const d = data as Record<string, unknown>;
  const unknown = Object.keys(d).filter((k) => !KEYS.has(k) && !k.startsWith('_'));
  if (unknown.length) throw new PolicyError(`unknown keys: ${unknown.join(', ')}`);

  const users = new Map<string, string>();
  const ids = new Set<string>();
  for (const [name, id] of Object.entries((d.users ?? {}) as Record<string, unknown>)) {
    if (!POLICY_NAME.test(name) || typeof id !== 'string' || !USER_ID.test(id)) {
      throw new PolicyError(`users: "${name}" must be a lower-case name mapped to a 24-character LibreChat user id`);
    }
    if (ids.has(id)) throw new PolicyError(`users: the id of "${name}" is listed twice`);
    ids.add(id);
    users.set(name, id);
  }
  if (!d.folders || typeof d.folders !== 'object' || Array.isArray(d.folders)) {
    throw new PolicyError('"folders" must map folder paths to lists of user names');
  }
  const folders = new Map<string, string[]>();
  for (const [rawPath, who] of Object.entries(d.folders as Record<string, unknown>)) {
    let folder: string;
    try {
      folder = cleanPolicyPath(rawPath);
    } catch {
      throw new PolicyError(`folders: "${rawPath}" is not a valid folder path`);
    }
    if (!folder) throw new PolicyError('folders: the whole drive cannot be granted; name its folders');
    if (!Array.isArray(who) || !who.length) throw new PolicyError(`folders: "${rawPath}" needs a list of user names or ["*"]`);
    for (const name of who) {
      if (name !== '*' && !users.has(name)) throw new PolicyError(`folders: "${rawPath}" names "${String(name)}", who is not in "users"`);
    }
    if (folders.has(folder)) throw new PolicyError(`folders: "${rawPath}" is listed twice`);
    folders.set(folder, who as string[]);
  }
  return { users, folders, hidden: [...stringList(d.hidden_names, 'hidden_names'), ...stringList(d.hidden_folders, 'hidden_folders')] };
}

export function policyFile(): string {
  return process.env.BERLINA_ELEMENTS_POLICY ?? '/elements-policy/policy.json';
}

let cache: { file: string; mtimeMs: number; policy: Policy | null; error: string | null; checkedAt: number } | null = null;

/** The policy in force, re-read when the file changes. An invalid new file keeps the previous policy, like Charlie. */
export function loadPolicy(file = policyFile()): { policy: Policy | null; error: string | null } {
  const now = Date.now();
  if (cache && cache.file === file && now - cache.checkedAt < 2000) return cache;
  let mtimeMs: number;
  try {
    mtimeMs = statSync(file).mtimeMs;
  } catch (err) {
    cache = { file, mtimeMs: -1, policy: cache?.file === file ? cache.policy : null, error: `policy.json cannot be read (${(err as NodeJS.ErrnoException).code ?? 'error'})`, checkedAt: now };
    return cache;
  }
  if (cache && cache.file === file && cache.mtimeMs === mtimeMs) {
    cache.checkedAt = now;
    return cache;
  }
  try {
    cache = { file, mtimeMs, policy: parsePolicy(readFileSync(file, 'utf8')), error: null, checkedAt: now };
  } catch (err) {
    cache = { file, mtimeMs, policy: cache?.file === file ? cache.policy : null, error: `policy.json was not loaded: ${(err as Error).message}`, checkedAt: now };
  }
  return cache;
}

export function forgetPolicyCache(): void {
  cache = null;
}

/**
 * Sets (or with an empty list removes) one folder's entry in policy.json. The file is re-read first, checked
 * the way Charlie checks it, backed up once as policy.json.before-berlina, and replaced atomically.
 */
export function setPolicyFolder(path: string, names: string[], file = policyFile()): void {
  const folder = cleanPolicyPath(path);
  if (!folder) throw new PolicyError('Charlie does not allow sharing the whole Elements drive; share its folders.');
  const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  parsePolicy(JSON.stringify(raw)); // refuse to edit a file that is already broken
  const folders = { ...(raw.folders as Record<string, string[]>) };
  const existing = Object.keys(folders).find((k) => cleanPolicyPath(k) === folder);
  if (names.length) folders[existing ?? folder] = names;
  else if (existing) delete folders[existing];
  const next = { ...raw, folders };
  const text = `${JSON.stringify(next, null, 2)}\n`;
  parsePolicy(text);
  const backup = join(dirname(file), `${basename(file)}.before-berlina`);
  if (!existsSync(backup)) copyFileSync(file, backup);
  const tmp = join(dirname(file), `.${basename(file)}.berlina-tmp`);
  writeFileSync(tmp, text, { mode: 0o644 });
  renameSync(tmp, file);
  forgetPolicyCache();
}

/** "*" never crosses a "/"; patterns are case-insensitive and apply to every name in a path. */
function globSource(pattern: string): string {
  return [...pattern]
    .map((c) => (c === '*' ? '[^/]*' : c === '?' ? '[^/]' : /[\\^$.|+()[\]{}]/.test(c) ? `\\${c}` : c))
    .join('');
}

export function hiddenMatcher(patterns: string[]): (relPath: string) => boolean {
  if (!patterns.length) return () => false;
  const re = new RegExp(`(?:^|/)(?:${patterns.map(globSource).join('|')})(?:/|$)`, 'iu');
  return (relPath) => re.test(relPath.normalize('NFC'));
}

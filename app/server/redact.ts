// Command lines (inspect Cmd/Entrypoint/healthcheck, the process list) can carry passwords and tokens. Berlina shows
// them with the values hidden. It errs on the side of hiding: a hidden port number costs nothing, a shown password does.
export const HIDDEN = '••••';

const SENSITIVE = '(?:pass(?:word|wd)?|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|key|auth\\w*|credentials?|session|cookie|salt|dsn)';

const RULES: Array<[RegExp, string]> = [
  // scheme://user:password@host
  [/([a-z][a-z0-9+.-]*:\/\/[^\s:/@'"]+):[^\s@'"]+@/gi, `$1:${HIDDEN}@`],
  // Authorization: Bearer x / Basic x
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, `$1 ${HIDDEN}`],
  // --password=x, password=x, PASSWORD: x, "token": "x", MY_SECRET=x
  [new RegExp(`([\\w.-]*${SENSITIVE}[\\w.-]*["']?\\s*(?:=|:)\\s*)("[^"]*"|'[^']*'|[^\\s,;&|)'"]+)`, 'gi'), `$1${HIDDEN}`],
  // --password x, -token x (flag, space, value); a following flag is left alone
  [new RegExp(`((?:^|\\s)--?[\\w.-]*${SENSITIVE}[\\w.-]*\\s+)(?!-)("[^"]*"|'[^']*'|\\S+)`, 'gi'), `$1${HIDDEN}`],
  // curl -u user:password, --user user:password
  [/((?:^|\s)(?:-u|--user)\s*)([^\s:]+):\S+/g, `$1$2:${HIDDEN}`],
  // mysql/mysqladmin -pSECRET (no space)
  [/((?:^|\s)-p)(?!\s)(\S+)/g, `$1${HIDDEN}`],
];

export function redactText(s: string): string {
  let out = s;
  for (const [re, to] of RULES) out = out.replace(re, to);
  return out;
}

const FLAG_ALONE = new RegExp(`^--?[\\w.-]*${SENSITIVE}[\\w.-]*$`, 'i');

/** An argv array: each element is redacted, and the value after a lone `--password`-style flag is hidden. */
export function redactArgs(args: readonly string[] | null | undefined): string[] {
  if (!args) return [];
  return args.map((a, i) => {
    const prev = args[i - 1];
    if (prev !== undefined && FLAG_ALONE.test(prev) && !a.startsWith('-')) return HIDDEN;
    if ((prev === '-u' || prev === '--user') && a.includes(':')) return `${a.split(':')[0]}:${HIDDEN}`;
    return redactText(a);
  });
}

/** Only labels that describe the container, never app settings someone put in a label. */
export function safeLabels(labels: Record<string, string> | null | undefined): Record<string, string> {
  return Object.fromEntries(
    Object.entries(labels ?? {}).filter(([k]) => /^(com\.docker\.compose\.|org\.opencontainers\.image\.)/.test(k) && k !== 'com.docker.compose.project.environment_file'),
  );
}

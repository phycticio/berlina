// Uptime Kuma as a Berlina module: status checks for every service, alerts by email, behind Berlina's login.
// scripts/config.mjs imports this file when berlina.yaml has `modules: { kuma: … }`.
//
//   modules:
//     kuma:
//       host: status.example.com        # default status.<first sign-in domain>
//       alerts_to: [it@example.com]     # who gets the alerts (needs mail in berlina.yaml)
//
// Kuma's own login is off: Caddy sends everyone through Berlina's login first (admins, with a second factor),
// and only Caddy can reach Kuma (its own network). Kuma's push address (/api/push/…) stays open, so jobs can
// report in; Berlina's nightly backup does (hooks/post-install.sh makes that monitor).
export const meta = {
  name: 'Uptime Kuma',
  description: { es: 'Comprueba que todo responde y avisa por email', en: 'Checks that everything answers and alerts by email' },
  memoryMb: 200,
  containers: ['berlina_kuma'],
  groups: [],
};

const IMAGE = 'louislam/uptime-kuma:2.5.13-slim-rootless@sha256:fcd08ebd043fbd3ab05a5d58d908d64fe72d05afab67aa0616aa7e623c4bd227';

export function configure(s, ctx) {
  const c = ctx.check;
  const kuma = s == null ? {} : c.object(s, 'modules.kuma');
  const alertsTo = c.list(kuma.alerts_to ?? [], 'modules.kuma.alerts_to').map((e, i) => c.email(e, `modules.kuma.alerts_to[${i}]`));
  if (alertsTo.length && !ctx.mail) c.fail('modules.kuma.alerts_to needs mail in berlina.yaml (Kuma sends the alerts through it)');
  return { host: c.host(kuma.host ?? `status.${ctx.signIn[0].domain}`, 'modules.kuma.host'), alertsTo };
}

export function render(k, ctx) {
  const url = `https://${k.host}`;
  return {
    services: {
      kuma: {
        image: IMAGE,
        container_name: 'berlina_kuma',
        restart: 'unless-stopped',
        mem_limit: '512m',
        environment: {
          UPTIME_KUMA_DB_TYPE: 'sqlite', // no "which database?" page on the first start
          TZ: ctx.timezone,
          // Kuma checks Berlina's addresses through Caddy; with Berlina's own authority it must trust it.
          ...(ctx.internalCa ? { NODE_EXTRA_CA_CERTS: ctx.internalCa.path } : {}),
        },
        volumes: ['kuma_data:/app/data', ...(ctx.internalCa ? [ctx.internalCa.mount] : [])],
        networks: ['kuma'],
        cap_drop: ['ALL'],
        security_opt: ['no-new-privileges:true'],
        // The image checks every 60 s after a 180 s grace; faster, so the installer knows sooner.
        healthcheck: { test: ['CMD', 'extra/healthcheck'], interval: '15s', timeout: '10s', retries: 5, start_period: '120s' },
      },
    },
    volumes: { kuma_data: {} },
    networks: { kuma: {} }, // only Kuma and Caddy: with its login off, whatever reaches Kuma is its admin
    backupVolumes: ['kuma_data'],
    route: { host: k.host, to: 'kuma:3001', auth: true, network: 'kuma', stream: true },
    accessRules: [
      { domain: k.host, resources: ['^/api/push/'], policy: 'bypass' },
      { domain: k.host, subject: 'group:admins', policy: 'two_factor' },
    ],
    launcher: { id: 'kuma', name: ctx.lang === 'es' ? 'Estado' : 'Status', url, description: meta.description[ctx.lang], groups: ['admins'], sso: true },
    env: { KUMA_URL: url },
  };
}

// After every module is rendered: what Kuma watches. Written to modules/kuma/generated/setup.json for
// setup.mjs (run by hooks/post-install.sh); no secrets in it.
export function generate(k, ctx, all) {
  const monitors = [
    { name: 'Berlina', url: `${ctx.siteUrl}/healthz` },
    ...ctx.signIn.map((s) => ({ name: `${ctx.lang === 'es' ? 'Inicio de sesión' : 'Sign-in'} (${new URL(s.url).hostname})`, url: `${s.url}/api/health` })),
    ...all.filter((m) => m.health).map((m) => ({ name: m.name, url: m.health })),
  ];
  // The connected apps' monitors (apps.d/, scripts/apps.mjs monitorFor), after Berlina's own; a name only once.
  for (const c of ctx.connectedMonitors ?? []) if (!monitors.some((x) => x.name === c.name)) monitors.push(c);
  for (const m of monitors) m.type = 'http';
  if (ctx.backup) monitors.push({ type: 'push', name: ctx.lang === 'es' ? 'Copias de Berlina' : 'Berlina backups', interval: 26 * 3600 });
  return {
    'modules/kuma/generated/setup.json': JSON.stringify(
      {
        url: `https://${k.host}`,
        monitors,
        alerts: k.alertsTo.length ? { to: k.alertsTo, host: ctx.mail.host, port: ctx.mail.port, from: ctx.mail.from, secret: ctx.mail.secret } : null,
      },
      null,
      2,
    ),
  };
}

// Sets Uptime Kuma up for Berlina, and again on every `berlina install` (it only adds what is missing):
//   1. the first Kuma account (user "berlina", password in <secrets>/kuma/admin.password), once;
//   2. the email alert (mail from berlina.yaml, to modules.kuma.alerts_to), for every monitor;
//   3. a monitor per service (Berlina, each sign-in address, each module) and a push monitor for the nightly backup
//      (token in <secrets>/kuma/backup-push.token); monitors that exist by name are left as they are;
//   4. Kuma's own login off and "trust the proxy" on: Berlina's login is in front (Caddy's forward_auth).
// Run by hooks/post-install.sh in Berlina's image, on Kuma's network:
//   node setup.mjs /work/generated/setup.json      (secrets at /secrets, Authelia's mail login at /mail)
// With "monitorsOnly" in the file (scripts/kuma-sync.sh, for a Kuma Berlina doesn't run): only step 3, never its
// account, alerts or settings, and only on a Kuma whose own login is off. With "dryRun", it only says what it would add.
// A monitor is added when Kuma has none by that name or address; one that exists is never changed.
// Kuma has no REST API for this; it speaks Socket.IO, done here by hand over Node's WebSocket.
import { readFileSync } from 'node:fs';

const cfg = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const USER = 'berlina';
const read = (f) => readFileSync(f, 'utf8').trim();
const only = cfg.monitorsOnly === true;
if (process.env.KUMA_DRY_RUN === '1') cfg.dryRun = true;
const password = only ? null : read('/secrets/admin.password');
const pushToken = only ? null : read('/secrets/backup-push.token');
const ALERT_NAME = 'Berlina email';
const log = (m) => console.log(`[kuma] ${m}`);
function die(m) {
  console.error(`[kuma] ${m}`);
  process.exit(1);
}
setTimeout(() => die('no answer from Kuma within 90 s'), 90_000).unref();

// ── A minimal Socket.IO v4 client: events, and calls that wait for the server's acknowledgement.
class Kuma {
  seen = new Map(); // event -> its latest arguments
  waiting = new Map(); // event -> resolve[]
  acks = new Map();
  next = 0;
  connect(url) {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(`${url}/socket.io/?EIO=4&transport=websocket`);
      this.ws.onerror = () => reject(new Error(`cannot reach ${url}`));
      this.ws.onclose = () => die('Kuma closed the connection');
      this.ws.onmessage = ({ data }) => {
        if (data[0] === '0') this.ws.send('40'); // Engine.IO open -> Socket.IO connect
        else if (data === '2') this.ws.send('3'); // ping -> pong
        else if (data.startsWith('40')) resolve();
        else if (data.startsWith('44')) reject(new Error(`refused: ${data.slice(2)}`));
        else if (data.startsWith('42')) {
          const [name, ...args] = JSON.parse(data.slice(2));
          this.seen.set(name, args);
          for (const r of this.waiting.get(name) ?? []) r(args);
          this.waiting.delete(name);
        } else if (data.startsWith('43')) {
          const m = /^43(\d+)(.*)$/s.exec(data);
          this.acks.get(Number(m[1]))?.(JSON.parse(m[2])[0]);
          this.acks.delete(Number(m[1]));
        }
      };
    });
  }
  call(name, ...args) {
    const id = this.next++;
    return new Promise((resolve) => {
      this.acks.set(id, resolve);
      this.ws.send(`42${id}${JSON.stringify([name, ...args])}`);
    });
  }
  wait(name) {
    if (this.seen.has(name)) return Promise.resolve(this.seen.get(name));
    return new Promise((resolve) => this.waiting.set(name, [...(this.waiting.get(name) ?? []), resolve]));
  }
}

const k = new Kuma();
await k.connect(process.env.KUMA_WS ?? 'ws://kuma:3001');
// After the handshake Kuma says "setup" (no account yet), then "autoLogin" (its login is off) or "loginRequired".
const state = await Promise.race([k.wait('autoLogin').then(() => 'auto'), k.wait('loginRequired').then(() => 'login')]);
if (state === 'login' && only) die("this Kuma asks for its own login: kuma-sync only works with Kuma's login off (Berlina's login in front)");
if (state === 'login') {
  if (k.seen.has('setup')) {
    const r = await k.call('setup', USER, password);
    if (!r.ok) die(`could not create Kuma's account: ${r.msg}`);
    log(`account "${USER}" created`);
  }
  const r = await k.call('login', { username: USER, password, token: '' });
  if (!r.ok) die(`could not sign in to Kuma as ${USER}: ${r.msg}`);
}
const [monitorList] = await k.wait('monitorList');
const [notificationList] = await k.wait('notificationList');

// 2. The email alert, kept in step with berlina.yaml's mail (and its password).
let alertId = null;
if (cfg.alerts && !only) {
  const a = cfg.alerts;
  const existing = notificationList.find((n) => n.name === ALERT_NAME);
  const r = await k.call(
    'addNotification',
    {
      name: ALERT_NAME,
      type: 'smtp',
      isDefault: true, // new monitors get it too
      applyExisting: true,
      active: true,
      smtpHost: a.host,
      smtpPort: a.port,
      smtpSecure: a.port === 465,
      smtpIgnoreTLSError: false,
      smtpUsername: read(`/mail/${a.secret}.username`),
      smtpPassword: read(`/mail/${a.secret}.password`),
      smtpFrom: `Berlina <${a.from}>`,
      smtpTo: a.to.join(', '),
    },
    existing?.id ?? null,
  );
  if (!r.ok) die(`email alert: ${r.msg}`);
  alertId = r.id;
  log(`email alerts to ${a.to.join(', ')}`);
}

// 3. Monitors, by name or address.
const sameUrl = (a, b) => {
  try {
    const x = new URL(a);
    const y = new URL(b);
    const p = (u) => u.pathname.replace(/\/+$/, '');
    return x.protocol === y.protocol && x.host.toLowerCase() === y.host.toLowerCase() && p(x) === p(y) && x.search === y.search;
  } catch {
    return false;
  }
};
const existing = Object.values(monitorList);
let added = 0;
for (const m of cfg.monitors) {
  if (existing.some((e) => e.name === m.name || (m.url && e.url && sameUrl(e.url, m.url)))) continue;
  if (cfg.dryRun) {
    log(`would add "${m.name}" (${m.url})`);
    added++;
    continue;
  }
  const base = {
    name: m.name,
    active: true,
    interval: m.interval ?? 60,
    retryInterval: m.interval ?? 60,
    resendInterval: 0,
    maxretries: m.type === 'push' ? 0 : 2,
    accepted_statuscodes: m.accepted ?? ['200-299'],
    // Berlina's email alert; on a Kuma Berlina doesn't run, the alerts that Kuma gives new monitors (its defaults).
    notificationIDList: alertId ? { [alertId]: true } : Object.fromEntries(notificationList.filter((n) => n.isDefault).map((n) => [n.id, true])),
    conditions: [],
    kafkaProducerBrokers: [],
    kafkaProducerSaslOptions: { mechanism: 'None' },
    rabbitmqNodes: [],
  };
  const monitor =
    m.type === 'push'
      ? { ...base, type: 'push', pushToken }
      : { ...base, type: 'http', url: m.url, method: 'GET', timeout: 48, maxredirects: 0, ignoreTls: false, upsideDown: false, expiryNotification: true };
  const r = await k.call('add', monitor);
  if (!r.ok) die(`monitor "${m.name}": ${r.msg}`);
  added++;
}
log(added ? `${added} monitor(s) ${cfg.dryRun ? 'to add' : 'added'} (${cfg.monitors.length} in all)` : `${cfg.monitors.length} monitors, nothing to add`);
if (only) process.exit(0);

// 4. Kuma's login off (Berlina's is in front), the proxy trusted, its address known (links in the alerts).
const s = await k.call('getSettings');
if (!s.ok) die(`settings: ${s.msg}`);
if (s.data.disableAuth !== true || s.data.trustProxy !== true || s.data.primaryBaseURL !== cfg.url) {
  const r = await k.call('setSettings', { ...s.data, disableAuth: true, trustProxy: true, primaryBaseURL: cfg.url }, password);
  if (!r.ok) die(`settings: ${r.msg}`);
  log("Kuma's own login off: Berlina's login is in front");
}
process.exit(0);

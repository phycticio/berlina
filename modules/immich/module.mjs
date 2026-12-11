// Immich as a Berlina module: the household's or team's photos and videos, backed up from the phone, with sign-in
// only through Berlina (OIDC). scripts/config.mjs imports this file when berlina.yaml has `modules: { immich: … }`.
//
//   modules:
//     immich:
//       host: photos.example.com        # default photos.<first sign-in domain>
//       library:                        # where the photos and videos go (default: a Docker volume)
//         drive: media                  # a writable drive from `drives`
//         folder: Immich                # a folder in it (made if missing)
//       machine_learning: false         # smart search, faces and duplicates: about 1.5 GB more memory
//
// Who may sign in: admins (with a second factor, and they are Immich's admins too), family and the "immich" group
// (Authelia's "immich" policy). Immich's password login is off; a first sign-in through Berlina makes the account.
// Immich's settings come from a file Berlina writes (<control_dir>/secrets/immich/immich.json), so its admin pages
// show them read-only: change them in berlina.yaml.
import { createHash } from 'node:crypto';

export const meta = {
  name: 'Immich',
  description: { es: 'Fotos y vídeos, copiados solos desde el móvil', en: 'Photos and videos, backed up from the phone' },
  memoryMb: 1200,
  containers: ['berlina_immich', 'berlina_immich_postgres', 'berlina_immich_redis'],
  groups: ['immich'],
};

const VERSION = 'v3.4.2';
const SERVER = `ghcr.io/immich-app/immich-server:${VERSION}@sha256:fc880c1bf665b4aab1e74c15e56ab871225989cd546536e6b77e771869af06bd`;
const ML = `ghcr.io/immich-app/immich-machine-learning:${VERSION}@sha256:739405742a79bd7447227c553bb62ed5491aa36acf00bc667af7f9c93b6fae91`;
// As in Immich's own docker-compose.yml for this version.
const POSTGRES = 'ghcr.io/immich-app/postgres:14-vectorchord0.4.3-pgvectors0.2.0@sha256:bcf63357191b76a916ae5eb93464d65c07511da41e3bf7a8416db519b40b1c23';
const VALKEY = 'docker.io/valkey/valkey:9@sha256:418652cfb58ef879d4978c33553735d7147016032d5aefaa14c828e611eb9dfd';
const FOLDER = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;

export function configure(s, ctx) {
  const c = ctx.check;
  const im = s == null ? {} : c.object(s, 'modules.immich');
  let library = null;
  if (im.library != null) {
    const l = c.object(im.library, 'modules.immich.library');
    if (typeof l.drive !== 'string' || !l.drive) c.fail('modules.immich.library.drive must be a drive id');
    const folder = l.folder ?? 'Immich';
    if (typeof folder !== 'string' || !FOLDER.test(folder)) c.fail('modules.immich.library.folder must be a folder name (letters, digits, space . _ -)');
    library = { drive: l.drive, folder };
  }
  const ml = im.machine_learning ?? false;
  if (typeof ml !== 'boolean') c.fail('modules.immich.machine_learning must be true or false');
  return { host: c.host(im.host ?? `photos.${ctx.signIn[0].domain}`, 'modules.immich.host'), library, ml };
}

// Immich's settings (merged by Immich with its defaults). The client secret is added by hooks/secrets.sh, which writes
// the file Immich reads; this one has no secrets.
function immichConfig(im, ctx) {
  const es = ctx.lang === 'es';
  return {
    server: { externalDomain: `https://${im.host}` },
    passwordLogin: { enabled: false },
    oauth: {
      enabled: true,
      issuerUrl: ctx.issuer,
      clientId: 'immich',
      clientSecret: '@@CLIENT_SECRET@@',
      scope: 'openid email profile immich',
      buttonText: es ? 'Entrar con Berlina' : 'Sign in with Berlina',
      autoRegister: true, // Berlina decides who gets in (Authelia's "immich" policy)
      autoLaunch: true, // the login page goes straight to Berlina
      roleClaim: 'immich_role', // Berlina's admins are Immich's admins
      storageLabelClaim: 'preferred_username',
      tokenEndpointAuthMethod: 'client_secret_post',
      signingAlgorithm: 'RS256',
    },
    machineLearning: { enabled: im.ml },
    newVersionCheck: { enabled: false }, // Berlina's releases pin Immich's version
  };
}

export function render(im, ctx) {
  const url = `https://${im.host}`;
  let libraryMount = 'immich_library:/data';
  if (im.library) {
    const d = ctx.drives.find((x) => x.id === im.library.drive);
    if (!d) ctx.check.fail(`modules.immich.library.drive: "${im.library.drive}" is not a drive id`);
    if (!d.writable) ctx.check.fail(`modules.immich.library.drive: "${d.id}" is read-only (writable: true, so Immich can save the uploads)`);
    libraryMount = `${d.path}/${im.library.folder}:/data`;
  }
  const config = `${JSON.stringify(immichConfig(im, ctx), null, 2)}\n`;
  const db = { DB_HOSTNAME: 'immich-postgres', DB_USERNAME: 'immich', DB_DATABASE_NAME: 'immich' };
  const services = {
    immich: {
      image: SERVER,
      container_name: 'berlina_immich',
      restart: 'unless-stopped',
      mem_limit: '2g',
      depends_on: { 'immich-postgres': { condition: 'service_healthy' }, 'immich-redis': { condition: 'service_healthy' } },
      environment: {
        ...db,
        REDIS_HOSTNAME: 'immich-redis',
        IMMICH_CONFIG_FILE: '/config/immich.json',
        TZ: ctx.timezone,
        ...(im.ml ? { IMMICH_MACHINE_LEARNING_URL: 'http://immich-ml:3003' } : {}),
        // Immich reaches the sign-in service by its public name, through Caddy; with Berlina's own authority it must trust it.
        ...(ctx.internalCa ? { NODE_EXTRA_CA_CERTS: ctx.internalCa.path } : {}),
      },
      // DB_PASSWORD, made by hooks/secrets.sh.
      env_file: [`${ctx.secrets}/immich/immich.env`],
      volumes: [libraryMount, `${ctx.secrets}/immich/immich.json:/config/immich.json:ro`, ...(ctx.internalCa ? [ctx.internalCa.mount] : [])],
      networks: ['immich', 'immich_db'],
      security_opt: ['no-new-privileges:true'],
      // Immich reads its settings when it starts: a change to them (not to the secret) recreates it.
      labels: { 'berlina.config-hash': createHash('sha256').update(config).digest('hex').slice(0, 16) },
      // The image's own check (immich-healthcheck), sooner than its default so the installer knows sooner.
      healthcheck: { test: ['CMD', 'immich-healthcheck'], interval: '15s', timeout: '10s', retries: 8, start_period: '120s' },
    },
    'immich-postgres': {
      image: POSTGRES,
      container_name: 'berlina_immich_postgres',
      restart: 'unless-stopped',
      mem_limit: '1g',
      shm_size: '128mb',
      environment: { POSTGRES_USER: 'immich', POSTGRES_DB: 'immich', POSTGRES_INITDB_ARGS: '--data-checksums' },
      // POSTGRES_PASSWORD (a file wouldn't do: Postgres reads it after dropping root, and the file is root's).
      env_file: [`${ctx.secrets}/immich/immich.env`],
      volumes: ['immich_postgres:/var/lib/postgresql/data'],
      networks: ['immich_db'], // internal: only Immich reaches it
      security_opt: ['no-new-privileges:true'],
      healthcheck: { test: ['CMD-SHELL', 'pg_isready -U immich -d immich'], interval: '10s', timeout: '5s', retries: 10, start_period: '30s' },
    },
    'immich-redis': {
      image: VALKEY,
      container_name: 'berlina_immich_redis',
      restart: 'unless-stopped',
      mem_limit: '256m',
      networks: ['immich_db'],
      security_opt: ['no-new-privileges:true'],
      healthcheck: { test: ['CMD-SHELL', 'redis-cli ping | grep -q PONG'], interval: '10s', timeout: '5s', retries: 10 },
    },
  };
  if (im.ml) {
    services['immich-ml'] = {
      image: ML,
      container_name: 'berlina_immich_ml',
      restart: 'unless-stopped',
      mem_limit: '2g',
      environment: { MACHINE_LEARNING_MODEL_REVISION: 'v2', TZ: ctx.timezone },
      volumes: ['immich_model_cache:/cache'],
      networks: ['immich_db'], // it downloads its models from Hugging Face the first time: not internal
      security_opt: ['no-new-privileges:true'],
    };
  }
  return {
    services,
    volumes: { immich_postgres: {}, ...(im.library ? {} : { immich_library: {} }), ...(im.ml ? { immich_model_cache: {} } : {}) },
    // immich_db is not internal: the machine-learning container downloads its models (Immich and Postgres need nothing
    // from outside, and no port is published).
    networks: { immich: {}, immich_db: {} },
    // The database goes in backups as a dump (hooks/backup.sh). The photos: their drive (in backup.drives), or this volume.
    backupVolumes: im.library ? [] : ['immich_library'],
    route: { host: im.host, to: 'immich:2283', auth: false, network: 'immich', stream: true },
    health: `${url}/api/server/ping`,
    oidcPolicies: {
      immich: {
        default_policy: 'deny',
        rules: [
          { policy: 'two_factor', subject: 'group:admins' },
          { policy: 'one_factor', subject: 'group:family' },
          { policy: 'one_factor', subject: 'group:immich' },
        ],
      },
    },
    oidcClients: [
      {
        client_id: 'immich',
        client_name: 'Immich',
        authorization_policy: 'immich',
        claims_policy: 'immich',
        consent_mode: 'implicit',
        require_pkce: true,
        pkce_challenge_method: 'S256',
        // The web login, Account settings (link or unlink), and the phone app's own scheme.
        redirect_uris: [`${url}/auth/login`, `${url}/user-settings`, 'app.immich:///oauth-callback'],
        scopes: ['openid', 'profile', 'email', 'immich'],
        response_types: ['code'],
        grant_types: ['authorization_code'],
        token_endpoint_auth_method: 'client_secret_post',
      },
    ],
    // immich_role: "admin" for Berlina's admins, "user" for everyone else, asked for with the "immich" scope.
    authelia: {
      userAttributes: { immich_role: { expression: '"admins" in groups ? "admin" : "user"' } },
      claimsPolicies: { immich: { custom_claims: { immich_role: {} } } },
      scopes: { immich: { claims: ['immich_role'] } },
    },
    launcher: { id: 'immich', name: ctx.lang === 'es' ? 'Fotos' : 'Photos', url, description: meta.description[ctx.lang], groups: ['admins', 'family', 'immich'], sso: true },
    env: { IMMICH_URL: url, IMMICH_LIBRARY: im.library ? `${im.library.drive}/${im.library.folder}` : 'volume' },
    files: { 'modules/immich/generated/immich.json': config },
  };
}

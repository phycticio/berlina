# Berlina: money (phase 8)

Goal: one place to follow the owner's money: bank accounts, spending, projects and investment funds, with charts and
forecasts in Berlina. Written on 2026-12-03.

This repo is public. No amounts, account names, account numbers or bank details go in git, in this plan or in
screenshots. Private details are in `PRIVATE.md`.

## Decisions (taken 2026-12-03)

| # | Question | Decision |
|---|---|---|
| 1 | Hostnames | `investments.mody.es` (Ghostfolio) and `money.mody.es` (Firefly III). Both are covered by the `*.mody.es` certificate (#11) and the `mody.es` cookie domain. |
| 2 | Who sees money | The owner (`admins`) and one family member, both with **full** access. A new group, `money-write`, opens both apps behind Berlina's login with a **second factor for everyone** (it's financial data), and Berlina's Money page with the right to change its settings. `money-read` (Money page only) exists for later. Both apps use **one shared household login**: Ghostfolio and Firefly keep a separate portfolio or ledger for each user, so separate accounts wouldn't share data. Berlina's login still records who went in. |
| 3 | Firefly's language | Spanish (`es_ES`). Ghostfolio's household account is set to Spanish and EUR too. |
| 4 | Fund history | The **full** list of purchases, sales and transfers between funds, from the bank's statements |
| 5 | Automatic bank sync | Not at first. The first imports are file imports (CSV/Excel). Enable Banking can come later (step 6). |

**DNS:** a wildcard `*.mody.es` record already points both names at the server, without Cloudflare's proxy (like
`converter.mody.es`). Proxied records (like `berlina` and `crm`) are better for these two; adding them in Cloudflare is
the owner's job.

## What each piece does

| Piece | Role | Why it was chosen |
|---|---|---|
| **Ghostfolio** | Funds, stocks and ETFs: holdings, what was paid, value over time, returns, fees, dividends, and how the money is split | Built for tracking a portfolio. It fetches daily prices (Yahoo/Morningstar ids, so many European funds can be found by ISIN), and prices can be entered by hand for funds it can't find. It has a JSON API. |
| **Firefly III** | Bank accounts, cards, spending by category, budgets, recurring bills, savings goals, and projects as tags | Double-entry personal finance with a full REST API and personal access tokens. A data importer reads bank CSV files and remembers each bank's file layout. |
| **Berlina Money page** | Net worth from both apps, charts and forecasts | Neither app forecasts well. Berlina already has the login, the activity log and a pattern for collecting data into SQLite (`metrics.sqlite`). |

Akaunting stays as it is. It does business accounting (invoices and customers), not personal money.

### Alternatives passed over

- **Actual Budget:** good budgeting with OIDC, but it doesn't track investments. It could replace Firefly if a budget set each month suits better than double-entry.
- **Wealthfolio:** started as a desktop app; Ghostfolio is the more mature server option.
- **Maybe Finance:** the company shut it down.

## What the server gives us (checked 2026-12-03)

- **Memory is tight.** The host has 16 GB. The Colima VM has 10 GB with about **2.7 GB available**, and its 2 GB swap is **full**. There are 69 containers. Everything below gets a memory limit, and the importer only runs when it's needed.
- **Disk:** the Extreme SSD has 327 GB free. The databases go in named volumes on the Colima disk, as Berlina's do, because Postgres on virtiofs is slow and risky.
- **Free loopback ports:** 8430, 8431 and 8432. In use: 81, 3000, 3080, 8080, 8095, 8400, 8820 and 9091.
- **Akaunting already does it this way:** Authelia forward-auth (admins, 2FA) in front, the app's own login after it, its port on loopback only, and other containers reach it at `host.docker.internal`.

## Design

### The `money` compose project

The compose file is in this repo under `money/`. `scripts/deploy.sh` copies it to `<project_dir>/money` with the rest of
the repo, and `scripts/money-up.sh` (run on the server) starts it. It is its own compose project (`money`), so
redeploying Berlina never restarts it.

| Service | Container | Image | Port | Memory limit |
|---|---|---|---|---|
| postgres | `money_postgres` | `postgres:16-alpine`, with two databases (`ghostfolio` and `firefly`) and a user for each | none | 256 MB |
| redis | `money_redis` | `valkey/valkey:9-alpine` (Ghostfolio's job queue and cache) | none | 64 MB |
| ghostfolio | `money_ghostfolio` | `ghostfolio/ghostfolio:<pinned>` | `127.0.0.1:8430` → 3333 | 1 GB (Node heap 640 MB; 512 MB was too little to start) |
| firefly | `money_firefly` | `fireflyiii/core:<pinned>` | `127.0.0.1:8431` → 8080 | 384 MB |
| cron | `money_cron` | `postgres:16-alpine` (busybox `crond` and `pg_dumpall`): calls Firefly's `/api/v1/cron/<token>` once a day for recurring transactions, bills and automatic budgets, and makes the nightly dump | none | 64 MB |
| importer | `money_importer` | `fireflyiii/data-importer:<pinned>`, compose `profiles: [import]`, so it only runs when started | `127.0.0.1:8432` → 8080 | 192 MB |

- Images are pinned to exact versions at install time, as Authelia is. Only Ghostfolio, Firefly and the importer have ports, all on loopback.
- With the importer stopped, the stack uses about **600 MB to 1 GB**. Before installing, check memory in the VM (`free -m`). If less than 1.5 GB is available, decide what to stop or trim first.
- Settings:
  - **Ghostfolio:** `ROOT_URL=https://investments.mody.es`, `DATABASE_URL`, `REDIS_*`, `ACCESS_TOKEN_SALT`, `JWT_SECRET_KEY`.
  - **Firefly:** `APP_URL=https://money.mody.es`, `APP_KEY` (32 characters), `TRUSTED_PROXIES=**`, `TZ=Europe/Madrid`, `MAIL_MAILER=log`, `STATIC_CRON_TOKEN`.
  - **Importer:** `FIREFLY_III_URL=http://firefly:8080` and a personal access token.
- **Secrets** go in `<control_dir>/secrets/money/` (mode 600) as env files (`postgres.env`, `ghostfolio.env`, `firefly.env`) and a `valkey.conf`, created once by `scripts/money-up.sh`. They are never printed (see the container env rule in the README).
- **Hardening:** `no-new-privileges` and no Docker socket. Only the importer needs internet (for bank providers), and only from step 6. Ghostfolio needs internet for prices.

### Login

| App | How you get in | Why |
|---|---|---|
| `investments.mody.es` | Authelia forward-auth (`admins` and `money-write`, `two_factor`) on **every path**. Then **no second login** (2026-12-03): `/` serves a page that gets a session from `/berlina-sso/token`, where NPM swaps the household security token for a JWT (`POST /api/v1/auth/anonymous`), and stores it as Ghostfolio's `auth-token` | Ghostfolio's OIDC would make one account per person, and the portfolio belongs to one account. The swap keeps the household account and Berlina's API access (same security token). If Ghostfolio renames `auth-token`, its own sign-in page comes back. |
| `money.mody.es` | Authelia forward-auth (`admins` and `money-write`, `two_factor`) on every path. Then **no second login** (2026-12-03): Firefly's `remote_user_guard` with the household account in `Remote-User` | Firefly trusts that header and checks nothing, and its port was reachable from any container through `host.docker.internal`. So Firefly has no port now: `money_gate` (nginx) owns `127.0.0.1:8431` and sets `Remote-User` only when NPM's shared secret comes with the request; whatever else a caller sends, Firefly sees no user. The API keeps using tokens. |
| Importer (`127.0.0.1:8432`) | No public host. It's used through an SSH tunnel (`ssh -L 8432:127.0.0.1:8432 home.local`) while an import runs, then stopped. | It holds a Firefly token and has no login of its own |

- **Nothing is exempt from the gate.** Berlina and Kuma talk to both apps directly at `host.docker.internal:8430/8431`, never through NPM, as Charlie's MCP does with Akaunting.
- Ghostfolio's **public access** (`/p/<id>`, `/api/v1/public/…`) stays off. Even if someone turned it on, it would still be behind the gate.
- After creating the owner's Ghostfolio account, turn off **User signup** in Ghostfolio's admin settings.
- **Authelia:** two rules above the final deny, with comments, as for `crm.mody.es`. Then run `validate-config` and recreate Authelia, which logs everyone out once (sessions are in memory).
- **NPM:** a new script, `scripts/money-setup.sh`, built like `sso-akaunting.sh` with `--undo`. It creates the two proxy hosts (cert #11, Websockets on, Block Common Exploits on), adds the same forward-auth snippet, and saves what was there before to `<control_dir>/backups/`. Add DNS records in Cloudflare if `*.mody.es` has no wildcard record.
- **Launcher:** two entries in `app/server/apps.ts`, "Investments" and "Money", visible to `admins` and `money-write`.

### Getting data in

- **Bank accounts (Firefly):**
  - Create the accounts with their opening balances on a start date (proposal: 1 January of this year).
  - Export transactions from the bank's website as CSV or Excel (save Excel as CSV), and import them with the importer.
  - Save the importer's settings for each account as JSON in `<control_dir>/money/import-configs/`, not in git, because they include account ids. Later imports reuse them.
  - Rules in Firefly set categories automatically (for example, by payee).
- **Projects (Firefly):** one **tag** per project (`project-<name>`), set on its transactions by hand or by a rule. Firefly has no total budget per project, so a project's target amount and dates are kept in Berlina (see Projects below). A **piggy bank** saves toward a project if needed.
- **Funds (Ghostfolio):**
  - One Ghostfolio account per bank or broker account, with the cash balance.
  - Find each fund by ISIN. If Yahoo knows it, prices come in every day. If not, use the `MANUAL` data source and enter prices from the bank's statement (monthly is enough).
  - Purchases, sales and fees come from the bank's statements, imported as CSV through Ghostfolio's import, or as opening entries (decision 4).
  - In Spain, moving money between funds is tax-free ("traspaso"). Record it as a sale and a purchase on the same day with no fee. Ghostfolio doesn't model taxes, so returns are before tax.

### Berlina: collector and storage

- New module `server/money.ts`. It calls the two APIs **with GET only**: the client function refuses any other method, because both tokens can also make changes.
  - **Firefly:** a personal access token, stored at `<control_dir>/secrets/money/firefly-berlina.token`.
  - **Ghostfolio:** the security token, traded for a JWT. The JWT lasts about 6 months, and the client trades again after a 401.
- It runs **every night at 05:30**, and an admin can also start it ("Refresh now", recorded in Activity).
  - The first run fills the history back to the start date. Both apps can rebuild past balances and portfolio values.
- **Storage:** a separate SQLite file, `/data/money.sqlite`, like `metrics.sqlite`. It can be deleted and rebuilt from the two apps.

  | Table | What it holds |
  |---|---|
  | `balance_daily` | date, source (`firefly` / `ghostfolio`), account id, account name, kind (cash / savings / investment / debt), balance in EUR |
  | `portfolio_daily` | date, value, net amount paid in, gain, for the whole portfolio and for each Ghostfolio account |
  | `holding_snapshot` | date, symbol or ISIN, name, quantity, value, amount paid, data source (`YAHOO` / `MANUAL`) |
  | `flow_monthly` | month, income, spending, by category and by project tag |
  | `scheduled` | upcoming recurring transactions and bills from Firefly (for the cash forecast) |
  | `money_settings` | per person: forecast assumptions, goals, and project targets and dates |

- **The API endpoints to use are checked in step 0** against the pinned versions. Likely ones:
  - **Ghostfolio (checked on 3.102.0, 2026-12-03):** `POST /api/v1/auth/anonymous` (security token → JWT), `GET /api/v2/portfolio/performance?range=max` (daily chart and totals), `GET /api/v1/portfolio/holdings`, `GET /api/v1/account`. Activities are at `/api/v1/activities` (not `/order`, as in Ghostfolio 2), and `POST /api/v1/admin/gather/<dataSource>/<symbol>` fetches a symbol's full price history.
  - **Firefly:** `GET /api/v1/accounts`, `/api/v1/chart/account/overview`, `/api/v1/insight/expense/category`, `/api/v1/insight/expense/tag`, `/api/v1/recurrences`, `/api/v1/bills`.
- **Privacy:**
  - Amounts are never written to logs or to Activity. Activity only records "refresh", "settings changed" and "page viewed".
  - Nothing is sent to Charlie or any model unless that's decided separately.
  - The page sends `Cache-Control: no-store`.

### Berlina: the Money page

The page is in the top bar for `admins`, `money-read` and `money-write`. It has tabs, and every chart covers 3 months, 1 year, 5 years or everything.

1. **Overview:**
   - net worth now, and its change this month and over 12 months;
   - net worth over time, stacked by kind: cash, savings, investments, debt;
   - this month's income, spending and savings rate.
2. **Investments:**
   - value against the net amount paid in over time (the gap between them is the gain);
   - returns over each period, as given by Ghostfolio;
   - a table of holdings: value, gain, share of the portfolio, and whether its price is current or entered by hand (prices older than 35 days are flagged);
   - the split by fund type, as a bar chart.
3. **Spending:**
   - income against spending each month, with the savings rate;
   - spending by category over 12 months, against the 12-month median for each;
   - the biggest changes.
4. **Projects:**
   - each project tag with what was spent, the target and dates (set here, by `money-write`), and money left;
   - spending over time against a straight line to the target.
5. **Forecasts:** all of them are scenarios, and the page says so above the charts: *"Scenarios from your own assumptions. Not predictions and not financial advice."*
   - **Cash, next 12 months:**
     - Starts from today's cash balances.
     - Adds Firefly's recurring transactions and bills on their dates.
     - Adds day-to-day spending: the 12-month median of spending that isn't recurring, shown as a band from the 25th to the 75th percentile.
     - Flags any month where the balance would fall under a minimum the owner sets.
   - **Wealth, 1 to 30 years:**
     - Starts from today's investments and savings.
     - Adds a monthly contribution. By default it is the median monthly saving over the last 12 months, and it can be changed.
     - Shows three yearly return scenarios (pessimistic, base and optimistic). Each can be changed and is net of fund fees.
     - Can show amounts in today's euros (inflation, 2 % by default) or in future euros.
   - **Goals:** a target amount and date, and the monthly saving each scenario needs to reach it.
   - **Range of outcomes** (later, step 5b): a Monte Carlo band (10th, 50th and 90th percentile) built from the portfolio's own monthly returns. Only shown once there are at least 3 years of monthly history; until then the three scenarios are used.
   - Assumptions are stored per person in `money_settings`, and changing them needs `money-write`.

Charts follow the existing pages (the same chart library and colours as Docker → Resources). Amounts are shown in EUR
with the browser's locale.

### Monitoring and backups

- **Kuma:** monitors for Ghostfolio (`http://host.docker.internal:8430/api/v1/health`) and Firefly (`http://host.docker.internal:8431/health`), both checked on 2026-12-03. Berlina's Money page shows when the last refresh happened and whether it failed.
- **Backups:**
  - A nightly `pg_dumpall` of `money_postgres` to `<control_dir>/backups/money/` (mode 600, 14 kept).
  - `money.sqlite` goes with Berlina's database backup.
  - These files hold financial data. Check what the existing restic backup (`mody_cloud_backup`) covers, and add this folder only if its copies are encrypted, which restic's are.
- **Restore test:** load the dump into a throwaway Postgres container and open both apps against it once.

## Steps

| # | Step | Done when |
|---|---|---|
| 0 | **Checks and decisions.** **Done on 2026-12-03** except the fund ISIN search (needs the fund list). Images pinned: Ghostfolio 3.102.0, Firefly III 6.7.15, data importer 2.3.8, Postgres 16.16, Valkey 9.0.8. The owner answers decisions 1–5. Check memory in the VM. Pin the image versions. Start Ghostfolio in a throwaway container and search the owner's fund ISINs. Confirm the API endpoints and health paths for the pinned versions. | Decisions written into this file, each fund marked "found" or "manual", and the endpoint list confirmed |
| 1 | **Install.** **Done on 2026-12-03**: stack up (fixed subnets 10.253.60.0/28 and .61.0/28, Docker's pools are full), NPM hosts #31 and #32, Kuma monitors, nightly dump tested, Ghostfolio household account created (EUR, Spanish, sign-up off). Still to do: the household Firefly account (first registration). Ghostfolio needed 1 GB (Node heap) and `sslmode=disable` (its database driver refuses Postgres without TLS when asked to prefer it). `money/compose.yaml`, secrets, `apps.money` in `berlina.yaml` and `berlina.example.yaml`, deploy, the Authelia rules, `scripts/money-setup.sh` (NPM hosts, DNS), launcher entries, Kuma monitors, the nightly dump | Both sites open only after Berlina's login with 2FA. Both ports answer on 127.0.0.1 only. Signup is off in Ghostfolio. A dump has been restored once. |
| 2 | **Data.** **Firefly loaded from Akaunting on 2026-12-03** (README → Money; every balance verified day by day). Akaunting stays until the household has moved over. Second pass on 2026-12-03 (61 new entries, verified). **Charlie's agent moved to Firefly on 2026-12-03** (now "Money", MCP `charlie_money_mcp` with its own Firefly token), so nothing new is written to Akaunting by Charlie. The first fund is in Ghostfolio (3 purchases, matches the bank). Firefly accounts, the first CSV imports with saved configs, rules for categories, project tags, recurring bills. Ghostfolio accounts and funds, purchase history or opening entries, manual prices. | Firefly balances match the bank on the start date and today. Ghostfolio's value for each fund matches the bank's statement within 1 %. |
| 3 | **Berlina collector and Overview, Investments and Spending tabs.** `server/money.ts`, `money.sqlite`, the GET-only client, the nightly job, "Refresh now", `money-read` and `money-write` | The page shows the same totals as both apps, and history back to the start date. An unknown token or a stopped app shows a clear error, not wrong numbers. |
| 4 | **Projects and Forecasts.** Project targets, the cash forecast, wealth scenarios, goals | Changing an assumption redraws the forecast at once. A test checks the scenario maths against a spreadsheet example. |
| 5 | **Polish.** 5a: a Money card on Berlina's home (net worth and 12-month change, admins only). 5b: the Monte Carlo band, once 3 years of history exist. | — |
| 6 | **Optional: automatic bank sync** through Enable Banking in the importer (PSD2; the free tier only works with accounts linked in its portal). Bank consent has to be renewed every 90 to 180 days, and Berlina would show when it's due. (The second login is gone since 2026-12-03, see Login.) | The owner decides after a month of CSV imports |

## Out of scope

- Taxes (Spanish personal income tax), invoices (Akaunting does those) and crypto wallets.
- Changing data in Ghostfolio or Firefly from Berlina. Berlina only reads.
- Buy or sell advice of any kind.

# Berlina's website

Generated from the repository: `catalog/` (apps, prices, the reference machine), `docs/` (the guides),
`app/package.json` (the version) and `site/pricing.yaml` (the consultancy's installation and upkeep prices, on
`/precios/` and in the calculator; only shown with the legal details below). Nothing on the site is written by hand
twice.

```sh
cd site && npm ci && node build.mjs    # → site/dist
node test.mjs                          # the calculator against the Market's estimate_savings (Node 24)
```

To look at it locally: `cd site/dist && python3 -m http.server 8000`, then http://127.0.0.1:8000.

## Publishing on Cloudflare Workers (once)

Cloudflare builds the site on every push to `main` and serves `site/dist` as a Worker with static assets only
(`wrangler.jsonc` at the repository's root says where the files are). It also reads `site/dist/_redirects`, which
sends `https://berlina.mody.cloud/install.sh` to the latest release's signed `install.sh` (no Cloudflare rule needed),
and answers missing pages with `site/dist/404.html`.

1. **Connect the repository.** In the Cloudflare dashboard of the account that holds `mody.cloud`: *Workers & Pages* →
   *Create* → *Import a repository* → GitHub → authorise Cloudflare for `phycticio/berlina` (only that repository is
   enough) → select it.
2. **Build settings:**

   | | |
   |---|---|
   | Project name | `berlina` (must match `name` in `wrangler.jsonc`) |
   | Production branch | `main` |
   | Build command | `cd site && npm ci && node build.mjs` |
   | Deploy command | `npx wrangler deploy` |
   | Root directory | *(empty: the build reads `catalog/` and `docs/` from the repository's root)* |
   | Build variable | `NODE_VERSION` = `24` |

   **Legal details** (build variables too, so they are on the site but not in the repository): `BERLINA_LEGAL_NAME`,
   `BERLINA_LEGAL_TAX_ID`, `BERLINA_LEGAL_ADDRESS`, `BERLINA_LEGAL_UPDATED` (YYYY-MM-DD) — who offers the installation and
   upkeep service, for the legal notice Spain's LSSI requires. Without them the production build fails on purpose (a
   pull request's preview builds without the paid offer). Locally, the same keys in `site/legal.yaml` (`name`,
   `tax_id`, `address`, `updated`), which git ignores.

   *Deploy*. The first build takes about a minute; open the `*.workers.dev` address Cloudflare shows to check it.
3. **Build only when the site changes** (optional): project → *Settings* → *Build* → *Build watch paths*: include
   `site/*`, `catalog/*`, `docs/*`, `app/package.json`, `wrangler.jsonc`.
4. **The domain:** project → *Settings* → *Domains & Routes* → *Add* → *Custom domain* → `berlina.mody.cloud`. Because
   `mody.cloud` is on the same account, Cloudflare adds the DNS record itself. A record for `berlina` takes precedence
   over a `*.mody.cloud` wildcard, so mody.cloud's multisite no longer answers for `berlina.mody.cloud`; nothing
   changes for the other names. The certificate is ready within a few minutes.
5. **Check:**

   ```sh
   curl -sI https://berlina.mody.cloud/ | head -1                       # HTTP/2 200
   curl -sI https://berlina.mody.cloud/install.sh | grep -i location    # …/releases/latest/download/install.sh
   curl -fsSL https://berlina.mody.cloud/install.sh | head -3           # the installer's first lines
   ```

After that, every merge to `main` republishes it. To try the Worker locally: `npx wrangler dev` from the repository's
root, after building.

**If the project was created with another deploy command** (Cloudflare's wizard may fill in something else): set
*Settings* → *Build* → *Deploy command* to `npx wrangler deploy` and retry the deployment.

## Elsewhere

`site/dist` is plain files: any static host serves it. Cloudflare Pages reads `_redirects` too (output directory `site/dist`). Hosts that don't (GitHub Pages, for one) need
the `/install.sh` redirect made elsewhere, e.g. a Cloudflare *Redirect Rule* on a proxied hostname: if the URI path
equals `/install.sh`, redirect (302) to `https://github.com/phycticio/berlina/releases/latest/download/install.sh`.

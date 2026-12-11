# Berlina's website

Generated from the repository: `catalog/` (apps, prices, the reference machine), `docs/` (the guides) and
`app/package.json` (the version). Nothing on the site is written by hand twice.

```sh
cd site && npm ci && node build.mjs    # → site/dist
node test.mjs                          # the calculator against the Market's estimate_savings (Node 24)
```

To look at it locally: `cd site/dist && python3 -m http.server 8000`, then http://127.0.0.1:8000.

## Publishing on Cloudflare Pages (once)

Cloudflare Pages builds the site on every push to `main` and serves `site/dist`. It also reads `site/dist/_redirects`,
which sends `https://berlina.mody.cloud/install.sh` to the latest release's signed `install.sh` (no Cloudflare rule
needed).

1. **Connect the repository.** In the Cloudflare dashboard of the account that holds `mody.cloud`: *Workers & Pages* →
   *Create* → *Pages* → *Connect to Git* → GitHub → authorise Cloudflare for `phycticio/berlina` (only that
   repository is enough) → select it.
2. **Build settings:**

   | | |
   |---|---|
   | Project name | `berlina` (the preview address becomes `berlina.pages.dev`) |
   | Production branch | `main` |
   | Framework preset | None |
   | Build command | `cd site && npm ci && node build.mjs` |
   | Build output directory | `site/dist` |
   | Root directory | *(empty: the build reads `catalog/` and `docs/` from the repository's root)* |
   | Environment variable | `NODE_VERSION` = `24` |

   *Save and Deploy*. The first build takes about a minute; open `https://berlina.pages.dev` to check it.
3. **Build only when the site changes** (optional): project → *Settings* → *Builds* → *Build watch paths*: include
   `site/*`, `catalog/*`, `docs/*`, `app/package.json`.
4. **The domain:** project → *Custom domains* → *Set up a custom domain* → `berlina.mody.cloud` → *Activate*. Because
   `mody.cloud` is on the same account, Cloudflare adds the `CNAME berlina → berlina.pages.dev` record itself
   (proxied). That record takes precedence over a `*.mody.cloud` wildcard, so mody.cloud's multisite no longer answers
   for `berlina.mody.cloud`; nothing changes for the other names. The certificate is ready within a few minutes.
5. **Check:**

   ```sh
   curl -sI https://berlina.mody.cloud/ | head -1                       # HTTP/2 200
   curl -sI https://berlina.mody.cloud/install.sh | grep -i location    # …/releases/latest/download/install.sh
   curl -fsSL https://berlina.mody.cloud/install.sh | head -3           # the installer's first lines
   ```

After that, every merge to `main` that touches the site, the catalog or the docs republishes it; pull requests get a
preview address of their own.

## Without Cloudflare Pages

`site/dist` is plain files: any static host serves it. Hosts that don't read `_redirects` (GitHub Pages, for one) need
the `/install.sh` redirect made elsewhere, e.g. a Cloudflare *Redirect Rule* on a proxied hostname: if the URI path
equals `/install.sh`, redirect (302) to `https://github.com/phycticio/berlina/releases/latest/download/install.sh`.

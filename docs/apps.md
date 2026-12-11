# Apps: Uptime Kuma, Charlie and Immich

Apps are optional. Choose them in the installer, with `MODULES=kuma,charlie,immich` in an answers file, or later:

```sh
sudo berlina app list
sudo berlina app add kuma
sudo berlina app add charlie --ai-provider mistral --ai-key-file /root/ai.key
sudo berlina app add immich --drive media --folder Immich
sudo berlina app remove charlie            # keeps its data; --purge deletes it
```

(On a Mac, without `sudo`.) Each app gets its own address — `status.<your domain>`, `chat.<your domain>` and `photos.<your domain>` by default
(`--host` to choose) — which must point at the machine like Berlina's. People sign in to them through Berlina, once.

Adding or removing an app restarts the sign-in service, which signs people out of the apps (not out of Berlina).

## Uptime Kuma: is everything up?

[Uptime Kuma](https://uptime.kuma.pet) checks Berlina, its sign-in addresses and each app, and the nightly
backup (an alert when a night's copy is missing). With mail set up, it emails the addresses in `modules.kuma.alerts_to` when something goes down.

- Only admins open it, with their second factor; Kuma's own login is off and only Berlina's proxy reaches it.
- Add your own checks (your website, your router…) in its page as usual.
- Kuma can't warn when its own machine is down: for that, use a check from outside as well.

## Charlie: an AI assistant

Charlie is [LibreChat](https://www.librechat.ai) set up for Berlina: "Sign in with Berlina" only, the AI provider you
choose, and three assistants to start with: Assistant (writing, summaries, translations), Documents (ask about a PDF, a Word file or a spreadsheet) and the Market (below).

- **Who may use it:** admins (with their second factor), and people in the `family` or `charlie` groups.
- **The provider:** `mistral` (France, EU), `openai`, `anthropic`, `openai-compatible` (any service with an
  OpenAI-style API: give `--ai-url`), `ollama` (models on your own machine: give `--ai-url`) or `none`. The key goes in
  `/var/lib/berlina/secrets/charlie/ai.key` and nowhere else. To change the provider later, edit `modules.charlie` in
  the settings and run `sudo berlina install`.
- What people write to Charlie goes to that provider. Choose one whose terms fit your data, or a local model with
  Ollama.
- Its conversations are in Charlie's own database (MongoDB), included in the nightly backup.

### The Market assistant

It is there whenever Charlie has a provider.

"We pay Dropbox for 8 people: what could we use instead, and what would we save?" The Market answers only with the apps
in Berlina's catalog (`catalog/`): what each one does and doesn't do, the prices of the services it replaces as the
vendors' pages showed them (with the date), and a savings estimate that counts the machine, its electricity and, if set,
the upkeep plan. Apps that aren't available yet are marked as coming; when nothing fits, it says so.

If the person agrees, it sends an install request: by email to `modules.charlie.market.leads_to` (needs mail), and
always kept in Berlina under **Activity → Requests**. It works best with a large model.

## Immich: photos and videos from the phones

[Immich](https://immich.app) keeps everyone's photos and videos at home: the official iPhone and Android apps back
them up as they are taken, and the web shows them by date, place and album, shared or not.

- **Who may use it:** admins (with their second factor; they are Immich's admins too), and people in the `family` or
  `immich` groups. Each person has their own library. Immich's own password login is off: the web and the phone apps
  sign in with Berlina, and someone's first sign-in makes their Immich account.
- **The phone app:** enter the address (`https://photos.<your domain>`), then "Sign in with Berlina".
- **Where the photos go:** a folder of a writable drive (`--drive ID --folder NAME`, or `modules.immich.library` in
  the settings), or Docker's own storage if you name no drive. On a drive, add it to the backup (`backup.drives`) so
  the photos are copied too; in Docker's storage they are copied with the rest. Immich's database (albums, faces,
  who shared what) goes in the nightly backup as a dump, and `berlina restore` puts it back.
- **Smart search, faces and duplicates** need Immich's machine-learning service: about 1.5 GB more memory, and it
  downloads its models the first time. Off by default; `--machine-learning` (or `machine_learning: true`) turns it on.
- **Settings** come from Berlina (the sign-in, the address, machine learning), so Immich's admin pages show them
  read-only. The rest of Immich (storage templates, jobs, users' quotas) is set in Immich as usual.
- **Space:** photos and videos take disk, and the backup as much again. Berlina's health page shows each drive's use.
- **Behind a proxy with an upload limit** (Cloudflare's free plan: 100 MB a request), long videos from the phone
  fail. On the same network, the app can use the machine's local address instead.


# Apps: Uptime Kuma and Charlie

Apps are optional. Choose them in the installer, with `MODULES=kuma,charlie` in an answers file, or later:

```sh
sudo berlina app list
sudo berlina app add kuma
sudo berlina app add charlie --ai-provider mistral --ai-key-file /root/ai.key
sudo berlina app remove charlie            # keeps its data; --purge deletes it
```

(On a Mac, without `sudo`.) Each app gets its own address — `status.<your domain>` and `chat.<your domain>` by default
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

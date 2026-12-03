#!/usr/bin/env python3
"""Copies the household ledger from Akaunting into Firefly III (PLAN-money.md). Akaunting is only read, never changed.

Run on the server (python3 -I):
  python3 -I <project_dir>/scripts/money-migrate-akaunting.py plan     what would happen; posts nothing
  python3 -I <project_dir>/scripts/money-migrate-akaunting.py run      copy everything not copied yet
  python3 -I <project_dir>/scripts/money-migrate-akaunting.py verify   compare every account's balance, day by day

`run` can be repeated: Akaunting entries already copied are recorded in the state file and skipped, so a second run
brings over only what was added to Akaunting since (changes to or deletions of entries already copied are NOT synced).

Private inputs, all under <control_dir> (never in git):
  secrets/money/firefly-migration.token   a Firefly personal access token (revoke it in Firefly when done)
  money/akaunting-map.json                Akaunting category id -> {category, tags}; account id -> {role, ...}
  money/akaunting-state.jsonl             written here: one line per copied entry (Akaunting key -> Firefly id)
Nothing secret and no amounts are printed, only counts and account names.
"""
import json, os, subprocess, sys, time, urllib.error, urllib.request
from collections import Counter, defaultdict
from datetime import date, timedelta
from decimal import Decimal

CONTROL = os.environ.get("BERLINA_CONTROL", os.path.expanduser("~/berlina-control"))
TOKEN_FILE = f"{CONTROL}/secrets/money/firefly-migration.token"
MAP_FILE = f"{CONTROL}/money/akaunting-map.json"
STATE_FILE = f"{CONTROL}/money/akaunting-state.jsonl"
FIREFLY = os.environ.get("FIREFLY_URL", "http://127.0.0.1:8431")
AK_DB = "akaunting-akaunting-db-1"
P = "aknc_"  # Akaunting's table prefix on this server
DOCKER = next((d for d in ("/opt/homebrew/bin/docker", "/usr/local/bin/docker", "docker") if d == "docker" or os.path.exists(d)))


# ---------- Akaunting (read only, through the database container)
def ak_rows(sql):
    """Each row comes back as one JSON object built by MariaDB."""
    out = subprocess.run([DOCKER, "exec", AK_DB, "sh", "-c",
                          'mariadb -u"$MYSQL_USER" -p"$MYSQL_PASSWORD" -N -r -e "$0" "$MYSQL_DATABASE"', sql],
                         check=True, capture_output=True, text=True).stdout
    return [json.loads(line) for line in out.splitlines() if line.strip()]


def load_akaunting():
    accounts = ak_rows(f"""select json_object('id', id, 'name', name, 'currency', currency_code, 'opening', opening_balance,
        'created', date(created_at)) from {P}accounts where deleted_at is null order by id""")
    txs = ak_rows(f"""select json_object('id', t.id, 'type', t.type, 'date', date(t.paid_at), 'amount', t.amount,
        'currency', t.currency_code, 'account', t.account_id, 'category', t.category_id, 'cat_name', c.name,
        'contact', ct.name, 'description', t.description, 'reference', t.reference)
        from {P}transactions t left join {P}categories c on c.id = t.category_id
        left join {P}contacts ct on ct.id = t.contact_id and ct.deleted_at is null
        where t.deleted_at is null order by t.paid_at, t.id""")
    transfers = ak_rows(f"""select json_object('id', tr.id, 'from', tr.expense_transaction_id, 'to', tr.income_transaction_id)
        from {P}transfers tr where tr.deleted_at is null order by tr.id""")
    return accounts, txs, transfers


# ---------- Firefly API
TOKEN = None


def ff(method, path, body=None, tries=4):
    data = None if body is None else json.dumps(body).encode()
    for attempt in range(tries):
        req = urllib.request.Request(f"{FIREFLY}/api/v1{path}", data=data, method=method, headers={
            "Authorization": f"Bearer {TOKEN}", "Accept": "application/vnd.api+json",
            "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=120) as r:
                raw = r.read()
                return json.loads(raw) if raw else {}
        except urllib.error.HTTPError as e:
            msg = e.read().decode(errors="replace")[:500]
            if e.code >= 500 and attempt < tries - 1:
                time.sleep(2 * (attempt + 1)); continue
            raise SystemExit(f"Firefly {method} {path}: HTTP {e.code}: {msg}")
        except urllib.error.URLError as e:
            if attempt < tries - 1:
                time.sleep(2 * (attempt + 1)); continue
            raise SystemExit(f"Firefly {method} {path}: {e}")


def ff_all(path):
    out, page = [], 1
    while True:
        sep = "&" if "?" in path else "?"
        r = ff("GET", f"{path}{sep}page={page}&limit=200")
        out += r.get("data", [])
        meta = r.get("meta", {}).get("pagination", {})
        if page >= meta.get("total_pages", 1):
            return out
        page += 1


# ---------- state
def load_state():
    state = {}
    if os.path.exists(STATE_FILE):
        for line in open(STATE_FILE):
            if line.strip():
                rec = json.loads(line); state[rec["key"]] = rec
    return state


def save_state(rec):
    fd = os.open(STATE_FILE, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
    with os.fdopen(fd, "a") as f:
        f.write(json.dumps(rec) + "\n")


# ---------- build what Firefly should get
def money(v):
    return f"{Decimal(str(v)).quantize(Decimal('0.01'))}"


SKIPPED = []


def build(accounts, txs, transfers, mapping):
    SKIPPED.clear()
    cats, acc_map = mapping["categories"], mapping["accounts"]
    transfer_cats = set(mapping.get("transfer_categories", []))
    tag_all = mapping.get("tag_all", "akaunting")
    by_id = {t["id"]: t for t in txs}
    in_transfer = set()
    items, problems = [], []
    for tr in transfers:
        a, b = by_id.get(tr["from"]), by_id.get(tr["to"])
        if not a or not b:
            problems.append(f"transfer {tr['id']}: a side is missing"); continue
        if a["currency"] != b["currency"] or Decimal(str(a["amount"])) != Decimal(str(b["amount"])):
            problems.append(f"transfer {tr['id']}: the two sides differ (currency or amount)"); continue
        in_transfer |= {a["id"], b["id"]}
        items.append({"key": f"transfer:{tr['id']}", "date": a["date"], "kind": "transfer", "split": {
            "type": "transfer", "date": a["date"], "amount": money(a["amount"]), "currency_code": a["currency"],
            "description": (a["description"] or b["description"] or "Transferencia").strip()[:255],
            "source_ak": a["account"], "destination_ak": b["account"], "tags": [tag_all],
            "notes": f"Migrado de Akaunting (transferencia {tr['id']}).", "external_id": f"akaunting-transfer:{tr['id']}"}})
    for t in txs:
        if t["id"] in in_transfer:
            continue
        if t["type"] not in ("income", "expense"):
            problems.append(f"entry {t['id']}: type {t['type']} outside a transfer"); continue
        if Decimal(str(t["amount"])) == 0:
            SKIPPED.append(f"entry {t['id']}: amount 0 (Firefly refuses it; it changes no balance)"); continue
        cid = str(t["category"]) if t["category"] is not None else None
        if cid in transfer_cats:
            problems.append(f"entry {t['id']}: transfer category but not in a transfer"); continue
        target = cats.get(cid)
        if target is None:
            problems.append(f"entry {t['id']}: category {cid} ({t['cat_name']}) has no mapping"); continue
        desc = (t["description"] or t["contact"] or t["cat_name"] or "Sin descripción").strip()[:255]
        notes = f"Migrado de Akaunting (movimiento {t['id']}). Categoría original: {t['cat_name']}."
        if t["reference"]:
            notes += f" Referencia: {t['reference']}."
        split = {"date": t["date"], "amount": money(t["amount"]), "currency_code": t["currency"], "description": desc,
                 "category_name": target["category"], "tags": [tag_all] + target["tags"], "notes": notes,
                 "external_id": f"akaunting:{t['id']}"}
        if t["type"] == "expense":
            split.update(type="withdrawal", source_ak=t["account"])
            if t["contact"]: split["destination_name"] = t["contact"].strip()[:255]
        else:
            split.update(type="deposit", destination_ak=t["account"])
            if t["contact"]: split["source_name"] = t["contact"].strip()[:255]
        items.append({"key": f"tx:{t['id']}", "date": t["date"], "kind": split["type"], "split": split})
    for a in accounts:
        if str(a["id"]) not in acc_map:
            problems.append(f"account {a['id']} ({a['name']}) has no mapping")
    items.sort(key=lambda i: (i["date"], i["key"]))
    return items, problems


def first_dates(accounts, txs):
    first = {}
    for t in txs:
        first[t["account"]] = min(first.get(t["account"], t["date"]), t["date"])
    out = {}
    for a in accounts:
        d = min(a["created"], first.get(a["id"], a["created"]))
        out[a["id"]] = (date.fromisoformat(d) - timedelta(days=1)).isoformat()
    return out


# ---------- commands
def cmd_plan(accounts, txs, transfers, mapping):
    items, problems = build(accounts, txs, transfers, mapping)
    state = load_state()
    todo = [i for i in items if i["key"] not in state]
    print(f"Akaunting: {len(accounts)} accounts, {len(txs)} entries, {len(transfers)} transfers")
    print(f"Firefly would get: {len(items)} transactions ({len(todo)} not copied yet): " +
          ", ".join(f"{k} {v}" for k, v in Counter(i['kind'] for i in todo).items()))
    print("By new category: " + ", ".join(f"{k} {v}" for k, v in sorted(Counter(
        i["split"].get("category_name", "(transfer)") for i in items).items(), key=lambda kv: -kv[1])))
    print("Project tags: " + ", ".join(f"{k} {v}" for k, v in sorted(Counter(
        t for i in items for t in i["split"]["tags"] if t != mapping.get("tag_all")).items(), key=lambda kv: -kv[1])))
    print(f"Payees: {len({i['split'].get('destination_name') or i['split'].get('source_name') for i in items} - {None})}")
    for s in SKIPPED:
        print(f"Skipped: {s}")
    if problems:
        print(f"PROBLEMS ({len(problems)}):"); [print("  " + p) for p in problems[:30]]
    else:
        print("No problems.")
    return problems


def ensure_accounts(accounts, txs, mapping):
    """Firefly asset accounts for the Akaunting ones (same names), with opening balances. Returns ak id -> ff id."""
    acc_map, state = mapping["accounts"], load_state()
    existing = {a["attributes"]["name"]: a["id"] for a in ff_all("/accounts?type=asset")}
    opening_dates = first_dates(accounts, txs)
    out = {}
    for a in accounts:
        key = f"account:{a['id']}"
        if key in state:
            out[a["id"]] = state[key]["firefly_id"]; continue
        if a["name"] in existing:
            raise SystemExit(f"Firefly already has an asset account named {a['name']!r} that this script didn't make; "
                             "rename or delete it first")
        if a["currency"] != "EUR":
            ff("POST", f"/currencies/{a['currency']}/enable", {})
        cfg = acc_map[str(a["id"])]
        body = {"name": a["name"], "type": "asset", "account_role": cfg.get("role", "defaultAsset"),
                "currency_code": a["currency"], "include_net_worth": cfg.get("include_net_worth", True),
                "active": True, "notes": cfg.get("notes", "Migrada de Akaunting.")}
        if Decimal(str(a["opening"])) != 0:
            body.update(opening_balance=money(a["opening"]), opening_balance_date=opening_dates[a["id"]])
        r = ff("POST", "/accounts", body)
        out[a["id"]] = r["data"]["id"]
        save_state({"key": key, "firefly_id": r["data"]["id"]})
        print(f"[account] {a['name']} -> Firefly account {r['data']['id']}")
    return out


def cmd_run(accounts, txs, transfers, mapping):
    if cmd_plan(accounts, txs, transfers, mapping):
        raise SystemExit("Fix the problems above (usually a missing category in akaunting-map.json) and run again.")
    accs = ensure_accounts(accounts, txs, mapping)
    items, _ = build(accounts, txs, transfers, mapping)
    state = load_state()
    todo = [i for i in items if i["key"] not in state]
    print(f"Copying {len(todo)} transactions…")
    t0 = time.time()
    for n, it in enumerate(todo, 1):
        s = dict(it["split"])
        if "source_ak" in s: s["source_id"] = accs[s.pop("source_ak")]
        if "destination_ak" in s: s["destination_id"] = accs[s.pop("destination_ak")]
        r = ff("POST", "/transactions", {"error_if_duplicate_hash": False, "apply_rules": False,
                                          "fire_webhooks": False, "transactions": [s]})
        save_state({"key": it["key"], "firefly_id": r["data"]["id"]})
        if n % 200 == 0 or n == len(todo):
            print(f"  {n}/{len(todo)} ({time.time() - t0:.0f} s)", flush=True)
    print("Done. Now: verify")


def cmd_verify(accounts, txs, transfers, mapping):
    state = load_state()
    sign = {"income": 1, "income-transfer": 1, "expense": -1, "expense-transfer": -1}
    daily = defaultdict(lambda: defaultdict(Decimal))
    for t in txs:
        daily[t["account"]][t["date"]] += sign[t["type"]] * Decimal(str(t["amount"]))
    ok = True
    for a in accounts:
        st = state.get(f"account:{a['id']}")
        if not st:
            print(f"[verify] {a['name']}: not in Firefly yet"); ok = False; continue
        days = sorted(daily[a["id"]])
        start = (date.fromisoformat(days[0]) if days else date.today()) - timedelta(days=1)
        r = ff("GET", f"/chart/account/overview?start={start.isoformat()}&end={date.today().isoformat()}&period=1D")
        series = next((s for s in (r if isinstance(r, list) else r.get("data", [])) if str(s.get("id", "")) == str(st["firefly_id"])
                       or s.get("label") == a["name"]), None)
        bal, run, mism = Decimal(str(a["opening"])), {}, 0
        for d in days:
            bal += daily[a["id"]][d]; run[d] = bal
        if series is None:
            print(f"[verify] {a['name']}: Firefly returned no balance series"); ok = False; continue
        entries = series.get("entries", {})
        ff_by_day = {k[:10]: Decimal(str(v)) for k, v in (entries.items() if isinstance(entries, dict) else
                                                          ((e.get("key") or e.get("date"), e.get("value")) for e in entries))}
        for d, expect in run.items():
            got = ff_by_day.get(d)
            if got is None or abs(got - expect) > Decimal("0.01"):
                mism += 1
        final_ff = ff("GET", f"/accounts/{st['firefly_id']}")["data"]["attributes"]["current_balance"]
        final_ok = abs(Decimal(str(final_ff)) - bal) <= Decimal("0.01")
        ok &= final_ok and mism == 0
        print(f"[verify] {a['name']}: today's balance {'matches' if final_ok else 'DIFFERS'}; "
              f"{len(run)} days with entries, {mism} days that differ")
    copied = sum(1 for k in state if k.startswith(("tx:", "transfer:")))
    print(f"[verify] copied transactions recorded: {copied}")
    print("[verify] ALL GOOD" if ok else "[verify] SOME DIFFERENCES (see above)")


def main():
    global TOKEN
    if len(sys.argv) != 2 or sys.argv[1] not in ("plan", "run", "verify"):
        raise SystemExit(__doc__)
    TOKEN = open(TOKEN_FILE).read().strip()
    mapping = json.load(open(MAP_FILE))
    data = load_akaunting()
    {"plan": cmd_plan, "run": cmd_run, "verify": cmd_verify}[sys.argv[1]](*data, mapping)


if __name__ == "__main__":
    main()

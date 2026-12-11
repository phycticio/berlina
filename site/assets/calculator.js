// The savings calculator on /ahorro/ and /en/savings/: rows of "service, plan, people, what you pay", worked out with
// site/calc.mjs (the Market assistant's sums) against the catalog the build wrote to /assets/catalog.json.
import { estimateSavings } from './calc.mjs';

const form = document.getElementById('calc');
const lang = form.dataset.lang === 'en' ? 'en' : 'es';
const es = lang === 'es';
const T = es
  ? { service: 'Servicio', plan: 'Plan', people: 'Personas', pay: 'Pagáis (€/mes, opcional)', remove: 'Quitar', pick: 'Elegid un servicio', year: 'año', subs: 'Lo que pagáis', berlina: 'Lo que cuesta Berlina', saving: 'Ahorro al año', noSaving: 'Sin ahorro que calcular', lines: 'Cada servicio', coming: 'Lo sustituirán apps que aún no están disponibles (no cuentan)', unknown: 'Sin calcular', notes: 'Supuestos', hw: 'Equipo', power: 'Luz', upkeep: 'Mantenimiento', planWord: 'Plan', vatIn: 'IVA incluido', vatOut: 'sin IVA', peopleWord: 'personas', checked: 'comprobado', partly: 'sustituye solo en parte' }
  : { service: 'Service', plan: 'Plan', people: 'People', pay: 'You pay (€/month, optional)', remove: 'Remove', pick: 'Choose a service', year: 'year', subs: 'What you pay', berlina: 'What Berlina costs', saving: 'Saving a year', noSaving: 'No saving to work out', lines: 'Each service', coming: "Will be replaced by apps that aren't available yet (not counted)", unknown: 'Not worked out', notes: 'Assumptions', hw: 'Machine', power: 'Electricity', upkeep: 'Upkeep', planWord: 'Plan', vatIn: 'VAT included', vatOut: 'without VAT', peopleWord: 'people', checked: 'checked', partly: 'only partly replaces' };

const fmt = new Intl.NumberFormat(es ? 'es-ES' : 'en-GB', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 });
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const rows = document.getElementById('rows');
const result = document.getElementById('result');
let catalog;

function row(service = '', plan = '', seats = 1) {
  const div = document.createElement('div');
  div.className = 'row';
  const options = catalog.services.map((s) => `<option${s.service === service ? ' selected' : ''}>${esc(s.service)}</option>`).join('');
  div.innerHTML = `<div><label>${T.service}<select name="service"><option value="">${T.pick}</option>${options}</select></label></div>
<div><label>${T.plan}<select name="plan"></select></label></div>
<div><label>${T.people}<input name="seats" type="number" min="1" max="500" value="${seats}"></label></div>
<div><label>${T.pay}<input name="pay" type="number" min="0" step="0.01"></label></div>
<div><button type="button" class="remove">${T.remove}</button></div>`;
  const svc = div.querySelector('[name=service]');
  const planSel = div.querySelector('[name=plan]');
  const fillPlans = (keep) => {
    const s = catalog.services.find((x) => x.service === svc.value);
    planSel.innerHTML = (s?.plans ?? []).map((p) => `<option${p === keep ? ' selected' : ''}>${esc(p)}</option>`).join('');
    planSel.disabled = !s;
  };
  svc.addEventListener('change', () => { fillPlans(); update(); });
  div.querySelector('.remove').addEventListener('click', () => { div.remove(); update(); });
  div.addEventListener('input', update);
  fillPlans(plan);
  rows.append(div);
}

// The upkeep plan picked (site/pricing.yaml through catalog.json), priced for the most people any row has.
function upkeep(subs) {
  const p = catalog.pricing.find((x) => x.id === document.getElementById('upkeep')?.value);
  if (!p) return {};
  const people = Math.max(1, ...subs.map((s) => s.seats ?? 1));
  const extra = p.extra_person_month_eur ? Math.max(0, people - p.people_included) * p.extra_person_month_eur : 0;
  const name = `${T.planWord} ${p.name[lang]}${extra ? ` (${people} ${T.peopleWord})` : ''}, ${p.vat === 'included' ? T.vatIn : T.vatOut}`;
  return { support: { name, eur_month: p.month_eur + extra } };
}

function update() {
  const subs = [...rows.querySelectorAll('.row')]
    .map((r) => ({
      service: r.querySelector('[name=service]').value,
      plan: r.querySelector('[name=plan]').value || undefined,
      seats: Number(r.querySelector('[name=seats]').value) || 1,
      pay: r.querySelector('[name=pay]').value,
    }))
    .filter((s) => s.service)
    .map(({ pay, ...s }) => (pay !== '' && Number(pay) >= 0 ? { ...s, eur_month: Number(pay) } : s));
  if (!subs.length) { result.innerHTML = ''; return; }
  const r = estimateSavings(catalog, subs, { lang, hardware: !document.getElementById('have').checked, ...upkeep(subs) });
  const line = (l) => `<li><strong>${esc(l.service)} ${esc(l.plan)}</strong> → ${esc(l.replaced_by)}: ${fmt.format(l.eur_year)}/${T.year} <span class="muted small">(${esc(l.basis)}; <a href="${esc(l.source)}" rel="nofollow noopener">${T.checked} ${esc(l.checked)}</a>)</span>${l.coverage === 'partial' ? ` <span class="small">· ${T.partly}</span>` : ''}</li>`;
  const c = r.berlina_costs;
  result.innerHTML = `<div class="result">
<p class="muted">${T.saving}</p>
<p class="big${r.saving_eur_year > 0 ? ' good' : ''}">${r.saving_eur_year == null ? T.noSaving : fmt.format(r.saving_eur_year)}</p>
<p>${T.subs}: <strong>${fmt.format(r.subscriptions_eur_year)}</strong>/${T.year} · ${T.berlina}: <strong>${fmt.format(r.berlina_eur_year)}</strong>/${T.year} (${T.hw} ${fmt.format(c.hardware.eur_year)}, ${T.power} ${fmt.format(c.power.eur_year)}${c.support ? `, ${T.upkeep} ${fmt.format(c.support.eur_year)}` : ''})</p>
${c.support ? `<p class="small muted">${esc(c.support.basis)}</p>` : ''}
${r.subscriptions.length ? `<h3>${T.lines}</h3><ul>${r.subscriptions.map(line).join('')}</ul>` : ''}
${r.replaced_by_planned_apps.length ? `<h3>${T.coming}</h3><ul>${r.replaced_by_planned_apps.map(line).join('')}</ul>` : ''}
${r.not_estimated.length ? `<h3>${T.unknown}</h3><ul>${r.not_estimated.map((u) => `<li>${esc(u.service)}: ${esc(u.reason)}</li>`).join('')}</ul>` : ''}
<h3>${T.notes}</h3><ul class="small">${r.assumptions.map((a) => `<li>${esc(a)}</li>`).join('')}</ul>
</div>`;
}

fetch('/assets/catalog.json')
  .then((res) => res.json())
  .then((c) => {
    catalog = c;
    row('Dropbox', 'Standard', 5);
    document.getElementById('add').addEventListener('click', () => row());
    document.getElementById('have').addEventListener('change', update);
    document.getElementById('upkeep')?.addEventListener('change', update);
    update();
  });

import { byId, fetchJson, within } from './dom.ts';
import { esc } from './view/code-display.ts';
import { type DecisionFilter, decisionBody, filterByDecision, papercutHTML, VERDICTS } from './papercut-list.ts';
import type { Papercut } from './run.ts';

const list = byId('list', HTMLDivElement), filter = byId('filter', HTMLSelectElement), count = byId('count', HTMLSpanElement);

let items: Papercut[] = [];

const isFilter = (value: string): value is DecisionFilter => value === 'all' || value === 'undecided' || VERDICTS.some(v => v === value);

const link = (item: Papercut): string =>
  `<a class="tm" href="/?run=${encodeURIComponent(item.run)}&t=${item.offsetS}" title="Open the run at this moment">${new Date(item.at).toLocaleString()}</a>`;

const deciding = (item: Papercut): string => `<details class="decide"><summary>decide</summary>
  <form data-report="${esc(item.id)}">
    <select name="decision">${VERDICTS.map(v => `<option${v === 'waiting' ? ' selected' : ''}>${v}</option>`).join('')}</select>
    <input name="commit" placeholder="commit" hidden>
    <input name="reason" placeholder="reason" required>
    <input name="evidence" placeholder="evidence" required>
    <button>save</button><span class="error"></span>
  </form></details>`;

function render(): void {
  const shown = filterByDecision(items, isFilter(filter.value) ? filter.value : 'all');
  count.textContent = `${shown.length} of ${items.length}`;
  list.innerHTML = shown.length ? shown.map(item => papercutHTML(item, link(item), deciding(item))).join('') : '<p class="none">No papercuts here.</p>';
}

async function load(): Promise<void> {
  items = await fetchJson<Papercut[]>('/api/papercuts');
  render();
}

filter.onchange = () => {
  history.replaceState(null, '', filter.value === 'all' ? location.pathname : `?decision=${filter.value}`);
  render();
};

function control(form: HTMLFormElement, name: string): HTMLSelectElement | HTMLInputElement {
  const node = form.elements.namedItem(name);

  if (!(node instanceof HTMLSelectElement || node instanceof HTMLInputElement)) throw new Error(`the form has no field ${name}`);

  return node;
}

list.onchange = e => {
  const select = e.target;

  if (select instanceof HTMLSelectElement && select.form) control(select.form, 'commit').hidden = select.value !== 'fixed';
};

list.onsubmit = async e => {
  e.preventDefault();
  const form = e.target;

  if (!(form instanceof HTMLFormElement)) return;
  const field = (name: string): string => control(form, name).value;

  const res = await fetch('/api/papercuts/decisions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(decisionBody(form.dataset.report ?? '', { decision: field('decision'), reason: field('reason'), evidence: field('evidence'), commit: field('commit') })),
  });

  if (res.ok) await load(); else within(form, '.error', HTMLSpanElement).textContent = await res.text();
};

filter.innerHTML = ['all', 'undecided', ...VERDICTS].map(v => `<option>${v}</option>`).join('');

const wanted = new URLSearchParams(location.search).get('decision') ?? 'all';

filter.value = isFilter(wanted) ? wanted : 'all';

void load();

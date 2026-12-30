import { simulateExample } from './example.js';

const scenarios = [
  ['weak', 'Unbestätigte Meldung'],
  ['profit', 'Gewinn am Kursziel'],
  ['loss', 'Verlust am Stopp'],
  ['partial', 'Teilausführung'],
  ['stale', 'Veraltete Kursdaten'],
  ['unfilled', 'Kauflimit nicht erreicht']
];
const currency = new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' });
const signed = new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR', signDisplay: 'exceptZero' });

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}
function amount(value, isNet) {
  const cls = !isNet || value === 0 ? '' : value > 0 ? 'gain' : 'loss';
  return el('strong', cls, (isNet ? signed : currency).format(value));
}
function metric(label, value, isNet = false) {
  const item = el('div', 'lab-metric');
  item.append(el('span', '', label), amount(value, isNet));
  return item;
}

function comparison(enabled, result, selected) {
  const row = el('div', 'lab-case' + (selected ? ' lab-current' : ''));
  const name = el('div', 'lab-case-name');
  name.append(el('span', '', enabled ? 'Mit Nachrichtenfilter' : 'Ohne Nachrichtenfilter'));
  if (selected) name.append(el('small', '', 'Ausgewählt'));
  const description = result.report.executions.length ? 'Kauf und Verkauf' : 'Kein Kauf';
  row.append(name, amount(result.report.daily_pnl, true), el('span', 'lab-description', description));
  return row;
}

export function exampleLab(renderEvents) {
  const lab = el('section', 'lab');
  lab.setAttribute('aria-label', 'Lokaler Testlauf');
  const box = el('div', 'panel lab-panel');
  box.append(
    el('h2', '', 'Welchen Unterschied macht der Nachrichtenfilter?'),
    el('p', 'lab-intro', 'Der Test läuft lokal mit fiktiven Daten und festen Regeln. Er nutzt keine KI und sendet keine Order an IBKR.')
  );
  const controls = el('div', 'lab-controls');
  const pick = el('label', 'lab-pick', 'Szenario');
  const scenario = el('select', 'lab-scenario');
  scenario.name = 'scenario';
  for (const [value, name] of scenarios) {
    const option = el('option', '', name);
    option.value = value;
    scenario.append(option);
  }
  pick.append(scenario);
  const filter = el('label', 'lab-filter');
  const news = el('input', 'lab-news');
  news.type = 'checkbox';
  news.name = 'useNews';
  news.checked = true;
  filter.append(news, el('span', '', 'Nachrichten berücksichtigen'));
  controls.append(pick, filter);
  const outcome = el('div', 'lab-outcome');
  outcome.setAttribute('aria-live', 'polite');
  outcome.setAttribute('aria-atomic', 'true');
  const events = el('div', 'lab-events');
  box.append(controls, outcome);
  lab.append(box, events);

  function update() {
    const withNews = simulateExample(scenario.value, true);
    const withoutNews = simulateExample(scenario.value, false);
    const current = news.checked ? withNews : withoutNews;
    const { report, summary, initial_cash, final_equity } = current;
    const fees = report.executions.reduce((total, row) => total + row.commission, 0);

    const comparisonBox = el('div', 'lab-comparison');
    comparisonBox.append(comparison(true, withNews, news.checked), comparison(false, withoutNews, !news.checked));
    const explanation = scenario.value === 'weak'
      ? 'Kurs und Volumen sind in beiden Varianten gleich. Der Filter blockiert den Kauf wegen des unbestätigten Gerüchts. Ohne Filter löst das Kurssignal einen Kauf aus, später greift der Stopp.'
      : 'Kurs und Volumen sind in beiden Varianten gleich. Der Nachrichtenfilter ändert das Ergebnis in diesem Szenario nicht.';
    const metrics = el('div', 'lab-metrics');
    metrics.append(metric('Startkapital', initial_cash), metric('Gebühren', fees), metric('Nettoergebnis', report.daily_pnl, true), metric('Endkapital', final_equity));
    outcome.replaceChildren(
      comparisonBox, el('p', 'lab-explain', explanation),
      el('h3', 'lab-selection', news.checked ? 'Testlauf mit Nachrichtenfilter' : 'Testlauf ohne Nachrichtenfilter'),
      el('p', 'lab-summary', summary), metrics,
      el('p', 'lab-note', 'Fiktiver Handelstag am 14. Januar 2026 in New York. Die Beispiele zeigen die Funktionsweise der Regeln und erlauben keine Aussage zur künftigen Rendite.')
    );
    events.replaceChildren(renderEvents(report));
  }

  scenario.addEventListener('change', update);
  news.addEventListener('change', update);
  update();
  return lab;
}

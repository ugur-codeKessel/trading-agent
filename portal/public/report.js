import { exampleLab } from './lab.js';

const number = new Intl.NumberFormat('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const decimal = new Intl.NumberFormat('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 10 });
const amount = (n, currency) => Number.isFinite(n) ? decimal.format(n) + ' ' + (currency || '(Währung offen)') : '—';
const units = new Intl.NumberFormat('de-DE', { maximumFractionDigits: 12 });
const dayLabel = new Intl.DateTimeFormat('de-DE', { dateStyle: 'full', timeZone: 'UTC' });
const stamp = new Intl.DateTimeFormat('de-DE', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Berlin' });
const clock = new Intl.DateTimeFormat('de-DE', { timeStyle: 'short', timeZone: 'America/New_York' });
const make = (tag, cls, value) => {
  const item = document.createElement(tag);
  if (cls) item.className = cls;
  if (value != null) item.textContent = value;
  return item;
};
function block(tag, cls, ...children) {
  const item = make(tag, cls);
  item.append(...children);
  return item;
}
const p = (value, cls = 'muted') => make('p', cls, value);
const dateText = day => dayLabel.format(new Date(day + 'T12:00:00Z'));

function metrics(report) {
  const cards = make('div', 'metrics');
  for (const [label, key] of [['Tagesergebnis','daily_pnl'], ['Realisiert','realized_pnl'], ['Unrealisiert','unrealized_pnl']]) {
    const n = report?.[key];
    const value = Number.isFinite(n)
      ? (n > 0 ? '+' : '') + number.format(n) + ' ' + (report.currency || '(Währung offen)') : '—';
    cards.append(block('div', 'metric', p(label), make('strong', n > 0 ? 'gain' : n < 0 ? 'loss' : '', value)));
  }
  const box = block('section', 'summary', cards, p('Werte für das gesamte Paperkonto. Realisierte und unrealisierte Beträge können andere Zeiträume abdecken.', 'note'));
  if (report.schema_version === 2) {
    box.append(p('KI-Kosten laut Tagesjournal, separat vom Handelsergebnis · ' +
      (report.model_cost_usd == null ? 'nicht gemeldet' : amount(report.model_cost_usd, 'USD')), 'note'));
  }
  return box;
}

function panel(title, count) {
  const head = block('div', 'panel-head', make('h2', '', title));
  if (count != null) head.append(make('span', 'count', count));
  return block('section', 'panel', head);
}
function positions(rows) {
  const box = panel('Offene Positionen', rows?.length);
  if (!rows?.length) {
    box.append(p(rows ? 'Für diesen Stand wurden keine Positionen gemeldet.' : 'Hier erscheinen die Bestände aus dem Paperkonto.', 'empty'));
    return box;
  }
  const table = make('table');
  table.append(block('thead', '', block('tr', '', ...['Instrument', 'Menge', 'Währung'].map(x => make('th', '', x)))));
  const body = make('tbody');
  for (const row of rows) {
    const name = block('td', '', make('strong', '', row.local_symbol || row.symbol || '—'));
    if (row.security_type) name.append(make('small', 'muted', row.security_type));
    body.append(block('tr', '', name, make('td', '', Number.isFinite(row.quantity) ? units.format(row.quantity) : '—'), make('td', '', row.currency || '—')));
  }
  table.append(body);
  box.append(table);
  return box;
}
function decisions(rows, example) {
  const box = panel('Entscheidungsjournal', rows?.length);
  if (!rows?.length) {
    box.append(p(rows ? 'Bis zum Berichtszeitpunkt gab es keine Journaleinträge.' : 'Hier erscheinen die Nachrichten, Entscheidungen und Begründungen des Agenten.', 'empty'));
    return box;
  }
  box.append(p(example ? 'Fiktiver Handelstag in New York, in zeitlicher Reihenfolge.' : 'Uhrzeiten in New York. Ob der Broker eine Order ausgeführt hat, siehst du unter „Ausführungen“.', 'note'));
  const actions = new Map([['BUY','Kaufen'], ['SELL','Verkaufen'], ['HOLD','Halten'], ['SKIP','Auslassen'], ['WAIT','Abwarten'],
    ['OPENED','Einstieg'], ['CALLED','Richtung gewählt'], ['PASSED','Ausgelassen'], ['KEPT','Gehalten'],
    ['TIGHTENED','Stopp angepasst'], ['WAITING','Prüfung läuft'], ['CLOSED','Ausstieg'], ['ROUTINE','Routine']]);
  const entries = rows.map((row, id) => ({row, id})).sort((a,b) => (example ? 1 : -1) * (Date.parse(a.row.timestamp) - Date.parse(b.row.timestamp)));
  const more = make('button', 'more', 'Weitere Einträge anzeigen');
  let i = 0;
  function showNext() {
    more.remove();
    for (const {row, id} of entries.slice(i, i + 20)) {
      const action = actions.get(row.action?.toUpperCase()) || row.action || 'Keine Entscheidung';
      const head = block('div', 'entry-head', make('strong', '', row.symbol || '—'), make('span', 'action', action), make('time', 'muted', clock.format(new Date(row.timestamp))));
      const article = block('article', 'entry', head);
      head.prepend(make('span', 'ref', '#' + (id + 1)));
      if (row.title) article.append(make('h3', '', row.title));
      const direction = row.direction === 'up' ? 'Steigend' : row.direction === 'down' ? 'Fallend' : row.direction;
      const info = example ? [] : [row.source, row.agent, direction, Number.isFinite(row.horizon_days) ? 'Horizont · ' + row.horizon_days + (row.horizon_days === 1 ? ' Handelstag' : ' Handelstage') : null].filter(Boolean);
      if (info.length) article.append(p(info.join('  /  '), 'note'));
      article.append(p(row.reason || 'Keine Begründung übermittelt.', 'reason'));
      box.append(article);
    }
    i += 20;
    if (i < entries.length) box.append(more);
  }
  more.type = 'button';
  more.addEventListener('click', showNext);
  showNext();
  return box;
}

function executions(report) {
  const example = report.mode === 'example';
  const rows = report.executions;
  const box = panel(example ? 'Simulierte Ausführungen' : 'Ausführungen', rows.length);
  if (!rows.length) {
    box.append(p(example ? 'In diesem Beispiel wurde nichts ausgeführt.' : 'Das Paperkonto hat für diesen Handelstag bisher keine Ausführungen gemeldet.', 'empty'));
    return box;
  }
  box.append(p(example ? 'Kurse und Gebühren sind frei gewählt.' : 'Ausführungen im gesamten Paperkonto. Gebühren können später eintreffen. Uhrzeiten in New York.', 'note'));
  const sorted = [...rows].sort((a,b) => (example ? 1 : -1) * (Date.parse(a.timestamp) - Date.parse(b.timestamp)));
  for (const fill of sorted) {
    const side = fill.side === 'BUY' ? 'Kauf' : 'Verkauf';
    const head = block('div', 'entry-head', make('strong', '', fill.symbol), make('span', 'action', side), make('time', 'muted', clock.format(new Date(fill.timestamp))));
    const line = units.format(fill.quantity) + ' × ' + amount(fill.price, fill.currency);
    const fee = fill.commission == null ? 'noch offen' : amount(fill.commission, fill.commission_currency);
    const item = block('article', 'entry', head, p(line, 'reason'), p('Gebühr · ' + fee, 'note'));
    if (Number.isFinite(fill.realized_pnl)) item.append(p('Realisiert · ' + amount(fill.realized_pnl, example ? report.currency : null), 'note'));
    const id = fill.decision_index;
    const decision = id == null ? null : report.decisions[id];
    if (decision) {
      const title = 'Journal #' + (id + 1) + ' · ' + (decision.title || 'Begründung anzeigen');
      item.append(block('details', 'explanation', make('summary', '', title), p(decision.reason || 'Keine Begründung übermittelt.', 'reason')));
    } else item.append(p('Keine eindeutige Zuordnung zum Journal.', 'note'));
    box.append(item);
  }
  return box;
}

function renderEvents(report) {
  const example = report.mode === 'example';
  const sidebar = make('div', 'sidebar');
  if (report.schema_version === 2) sidebar.append(executions(report));
  else sidebar.append(block('section', 'panel', make('h2', '', 'Ausführungen'), p('Dieses ältere Berichtsformat enthält keine Ausführungen.', 'note')));
  if (!example || report.positions.length) sidebar.append(positions(report.positions));
  return block('div', 'columns', decisions(report.decisions, example), sidebar);
}

function gettingStarted() {
  const box = panel('So kannst du starten');
  box.append(p('Unter „Beispiel ausprobieren“ kannst du mit fiktiven Kursen prüfen, wann eine Order zustande kommt und wie sich Gebühren auswirken. Das Beispiel bleibt im Browser.', 'reason'));
  const links = block('div', 'setup-links');
  for (const [label, file] of [['Kostenlose IBKR-Testversion', 'free-trial'], ['Trader Workstation herunterladen', 'download-tws']]) {
    const link = make('a', '', label);
    link.href = 'https://www.interactivebrokers.ie/de/trading/' + file + '.php';
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    links.append(link);
  }
  box.append(links, p('Für den Verbindungstest die Trader Workstation im Paper-Modus mit lokalem API-Lesezugriff verwenden. Für den Bericht ist ein verbundener Exporter auf dem Testrechner erforderlich.', 'note'));
  return box;
}

export async function showReport(element, email) {
  element.className = 'report';
  const logout = make('button', 'logout', 'Abmelden');
  const brand = block('div', 'brand', make('strong', '', 'codekessel'), make('span', '', 'Trading Agent'));
  const top = block('header', 'top', block('div', 'wrap bar', brand, make('span', 'email', email), logout));
  const select = make('select');
  select.setAttribute('aria-label', 'Handelstag in New York');
  const refresh = make('button', 'refresh', 'Aktualisieren');
  refresh.type = logout.type = 'button';
  const title = block('div', 'title', make('span', 'badge', 'Simulation'), make('h1', '', 'Tagesbericht'));
  const demo = make('button', 'example-toggle', 'Beispiel ausprobieren');
  demo.type = 'button';
  demo.setAttribute('aria-pressed', 'false');
  const controls = block('div', 'controls', select, refresh, demo);
  const content = make('div');
  const status = make('div', 'status');
  status.setAttribute('role','status');
  const error = make('div', 'error');
  error.setAttribute('role','alert');
  const paper = block('div', 'paper', status, content, p('IBKR Paper Trading  ·  Nur Lesezugriff  ·  Handelstage nach New Yorker Zeit', 'foot'));
  const lab = exampleLab(renderEvents);
  lab.hidden = true;
  const main = block('div', 'wrap', block('div', 'tools', title, controls), error, paper, lab);
  demo.addEventListener('click', () => {
    const example = lab.hidden;
    lab.hidden = !example;
    paper.hidden = select.hidden = refresh.hidden = example;
    title.querySelector('h1').textContent = example ? 'Ein Handelstag im Beispiel' : 'Tagesbericht';
    title.querySelector('.badge').textContent = example ? 'Fiktive Daten' : 'Simulation';
    demo.textContent = example ? 'Zurück zum Bericht' : 'Beispiel ausprobieren';
    demo.setAttribute('aria-pressed', String(example));
  });
  element.replaceChildren(top, main);
  logout.addEventListener('click', async () => {
    logout.disabled = true;
    try {
      const result = await fetch('/api/auth?logout=1', { method: 'POST', cache: 'no-store' });
      if (!result.ok) throw new Error();
      element.replaceChildren();
      location.replace('/');
    } catch {
      error.textContent = 'Abmeldung fehlgeschlagen. Bitte versuche es erneut.';
      logout.disabled = false;
    }
  });

  async function load(day = '') {
    select.disabled = refresh.disabled = true;
    error.textContent = '';
    status.className = 'status';
    status.textContent = 'Bericht wird geladen …';
    content.replaceChildren();
    try {
      const res = await fetch('/api/report' + (day ? '?day=' + encodeURIComponent(day) : ''), { cache: 'no-store' });
      if (res.status === 401 || res.status === 403) {
        element.replaceChildren();
        location.replace('/');
        return;
      }
      if (!res.ok) throw new Error();
      const {days, report, configured} = await res.json();
      if (report && (report.mode !== 'paper_trading' || (day && day !== report.trading_day))) throw new Error();
      select.replaceChildren(new Option('Neuester Bericht', ''));
      for (const d of [...days].sort().reverse()) select.add(new Option(dateText(d), d));
      select.value = day;
      if (report) {
        const captured = new Date(report.captured_at);
        const age = Date.now() - captured.getTime();
        const feed = report.market_data_live === true ? 'Echtzeitfeed beim Export' : report.market_data_live === false ? 'Kein Echtzeitfeed beim Export' : 'Datenfeed unbekannt';
        const stale = age >= 86400000;
        const time = 'Stand ' + stamp.format(captured) + ' Uhr (Berlin) · ' + feed;
        status.className = 'status ' + (stale || report.market_data_live !== true ? 'warning' : 'available');
        status.replaceChildren(make('strong', '', dateText(report.trading_day)), p(time + (stale ? ' · Älter als 24 Stunden' : '')));
      } else {
        status.className = 'status warning';
        status.replaceChildren(make('strong', '', configured ? 'Noch kein Tagesbericht' : 'Berichtsspeicher nicht verbunden'), p(configured ? 'Es liegt noch kein Export aus dem IBKR-Paperkonto vor. Nach dem ersten Upload kannst du den Bericht hier abrufen.' : 'Damit hier Tagesberichte erscheinen, muss der private Berichtsspeicher eingerichtet werden.'));
      }
      if (report) content.replaceChildren(metrics(report), renderEvents(report));
      else content.replaceChildren(gettingStarted());
    } catch {
      status.className = 'status warning';
      status.textContent = 'Der Bericht konnte nicht geladen werden. Bitte aktualisiere die Ansicht.';
    } finally {
      select.disabled = select.options.length < 2;
      refresh.disabled = false;
    }
  }
  select.addEventListener('change', () => load(select.value));
  refresh.addEventListener('click', () => load(select.value));
  await load();
}

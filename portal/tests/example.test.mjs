import test from 'node:test';
import assert from 'node:assert/strict';
import { simulateExample } from '../public/example.js';

const scenarios = ['profit', 'loss', 'stale', 'weak', 'unfilled', 'partial'];
const ny = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/New_York' });
test('Gleiche Eingaben ergeben unabhängig vom vorigen Aufruf den gleichen Testlauf', () => {
  const first = simulateExample();
  first.report.executions[0].price = 0;
  first.report.decisions.length = 0;
  assert.deepEqual(simulateExample(), simulateExample('profit', true));
  assert.equal(simulateExample().report.executions[0].price, 100);
  assert.throws(() => simulateExample('constructor'), RangeError);
  assert.throws(() => simulateExample('__proto__'), RangeError);
  assert.throws(() => simulateExample('loss', 'false'), TypeError);
});

for (const scenario of scenarios) {
  for (const useNews of [true, false]) {
    test(scenario + (useNews ? ' mit Nachrichtenfilter' : ' ohne Nachrichtenfilter'), () => {
      const result = simulateExample(scenario, useNews);
      const { report, initial_cash, final_equity, summary } = result;
      assert.deepEqual(result, simulateExample(scenario, useNews));
      assert.equal(initial_cash, 10000);
      assert.equal(report.mode, 'example');
      assert.equal(report.schema_version, 2);
      assert.equal(report.model_cost_usd, null);
      assert.equal(report.market_data_live, false);
      assert.equal(report.currency, 'EUR');
      assert.ok(summary.length);
      assert.equal(report.trading_day, '2026-01-14');
      assert.equal(report.decisions.some(d => d.kind === 'news'), useNews);
      for (const row of [...report.decisions, ...report.executions]) {
        assert.equal(ny.format(Date.parse(row.timestamp)), report.trading_day);
        assert.ok(Date.parse(row.timestamp) <= Date.parse(report.captured_at));
        assert.equal(row.symbol, 'TEST-FIKTIV');
      }
      const net = { profit: 38, partial: 14, loss: -22, weak: useNews ? 0 : -22, stale: 0, unfilled: 0 }[scenario];
      assert.equal(final_equity, initial_cash + net);
      assert.equal(report.daily_pnl, net);
      assert.equal(report.realized_pnl, net);
      assert.equal(report.unrealized_pnl, 0);
      assert.deepEqual(report.positions, []);
      if (!net) {
        assert.deepEqual(report.executions, []);
        assert.equal(report.decisions.at(-1).action, 'SKIP');
        assert.equal(report.decisions.some(d => d.action === 'BUY'), scenario === 'unfilled');
        assert.match(report.decisions.at(-1).reason, { stale: /300 Sekunden/, weak: /unbestätigt/, unfilled: /100,04 €/ }[scenario]);
        return;
      }
      assert.equal(report.executions.length, 2);
      const [buy, sell] = report.executions;
      assert.equal(buy.side, 'BUY');
      assert.equal(buy.realized_pnl, null);
      assert.equal(buy.price, 100);
      assert.equal(sell.side, 'SELL');
      assert.equal(sell.realized_pnl, net);
      assert.equal(sell.price, net < 0 ? 99 : 102);
      assert.ok(Date.parse(buy.timestamp) < Date.parse(sell.timestamp));
      for (const execution of report.executions) {
        assert.equal(execution.quantity, scenario === 'partial' ? 8 : 20);
        assert.equal(execution.currency, 'EUR');
        assert.equal(execution.commission, 1);
        assert.equal(execution.commission_currency, 'EUR');
        const decision = report.decisions[execution.decision_index];
        assert.equal(decision.action, execution.side);
        assert.ok(Date.parse(decision.timestamp) < Date.parse(execution.timestamp));
      }
      assert.equal((sell.price - buy.price) * buy.quantity - buy.commission - sell.commission, net);
    });
  }
}

test('Teilausführung ohne doppelte Kauforder und Ausstieg erst nach bestätigter Stornierung', () => {
  const { report, final_equity } = simulateExample('partial');
  const [buy, sell] = report.executions;
  const purchases = report.decisions.filter(d => d.action === 'BUY');
  assert.equal(purchases.length, 1);
  assert.match(purchases[0].title, /20 Stück/);
  const partial = report.decisions.find(d => d.kind === 'partial');
  const cancel = report.decisions.find(d => d.kind === 'cancel');
  assert.match(partial.reason, /keine zweite Kauforder/);
  assert.match(cancel.reason, /Stornierung von 12 Stück/);
  assert.ok(buy.timestamp < partial.timestamp && partial.timestamp < cancel.timestamp && cancel.timestamp < sell.timestamp);
  assert.equal(sell.quantity, buy.quantity);
  assert.equal(final_equity, 10014);
});

test('Der Filter verändert keine Ausführungspreise und kennt den späteren Kurs beim Einstieg nicht', () => {
  assert.deepEqual(simulateExample('profit').report.decisions.slice(0, 2), simulateExample('loss').report.decisions.slice(0, 2));
  assert.deepEqual(simulateExample('weak', false), simulateExample('loss', false));
  const trades = enabled => simulateExample('profit', enabled).report.executions.map(({decision_index, ...fill}) => fill);
  assert.deepEqual(trades(true), trades(false));
});

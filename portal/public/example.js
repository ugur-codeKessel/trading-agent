// Fixed synthetic observations, in euro cents. No clock, model, broker or external data.
const DAY = '2026-01-14';
const at = time => DAY + 'T' + time + '-05:00';
const SYMBOL = 'TEST-FIKTIV';
const CASH = 1_000_000;
const LIMIT = 10_000;
const STOP = 9_900;
const TARGET = 10_200;
const FEE = 100;
const RISK = 2_200;
const POSITION_CAP = CASH / 4;
const eur = cents => (cents / 100).toFixed(2).replace('.', ',') + ' €';
const fixtures = {
  profit:   { confirmed: true,  quoteTime: '09:34:55', asks: [10004, 10000], bid: 10200 },
  partial:  { confirmed: true,  quoteTime: '09:34:55', asks: [10004, 10000], bid: 10200, available: 8 },
  loss:     { confirmed: true,  quoteTime: '09:34:55', asks: [10004, 10000], bid: 9900 },
  stale:    { confirmed: true,  quoteTime: '09:30:00', asks: [10004, 10000], bid: 10200 },
  weak:     { confirmed: false, quoteTime: '09:34:55', asks: [10004, 10000], bid: 9900 },
  unfilled: { confirmed: true,  quoteTime: '09:34:55', asks: [10004, 10012], bid: 10200 }
};

export function simulateExample(scenario = 'profit', useNews = true) {
  if (typeof scenario !== 'string' || !Object.hasOwn(fixtures, scenario)) {
    throw new RangeError('Unbekanntes Testszenario.');
  }
  if (typeof useNews !== 'boolean') throw new TypeError('Der Nachrichtenfilter erwartet einen Wahrheitswert.');

  const input = fixtures[scenario];
  const decisions = [];
  const executions = [];
  const record = (time, kind, action, title, reason) => decisions.push({
    timestamp: at(time), symbol: SYMBOL, kind, action, title, reason,
    source: 'Fiktive Testdaten', agent: 'Feste Regeln ohne KI',
    direction: null, chance: null, horizon_days: null
  }) - 1;
  let cash = CASH;
  function finish(summary) {
    // All scenarios end flat. Only executions incur fees.
    const net = (cash - CASH) / 100;
    return {
      initial_cash: CASH / 100, final_equity: cash / 100, summary,
      report: {
        schema_version: 2, mode: 'example', model_cost_usd: null,
        captured_at: at('16:00:00'), trading_day: DAY, market_data_live: false,
        currency: 'EUR', daily_pnl: net, realized_pnl: net, unrealized_pnl: 0,
        positions: [], decisions, executions
      }
    };
  }
  if (useNews) {
    record('09:31:00', 'news', 'WAIT',
      input.confirmed ? 'Testfirma bestätigt einen neuen Großauftrag' : 'Gerücht über einen möglichen Großauftrag der Testfirma',
      input.confirmed
        ? 'Die fiktive Unternehmensmeldung bestätigt den Auftrag. Vor einem Kauf müssen auch Kurs und Volumen die Regeln erfüllen.'
        : 'Die fiktive Meldung enthält keine Bestätigung der Testfirma. Der Filter verlangt einen bestätigten Auftrag.');
  }

  const signalTime = '09:35:00';
  const age = (Date.parse(at(signalTime)) - Date.parse(at(input.quoteTime))) / 1000;
  if (age > 60) {
    record(signalTime, 'risk', 'SKIP', 'Kursdaten veraltet',
      'Die letzte Kursmeldung ist ' + age + ' Sekunden alt. Erlaubt sind höchstens 60 Sekunden. Die Prüfung endet vor der Order.');
    return finish('Kein Kauf. Die Kursdaten waren zu alt.');
  }
  const last = 10000;
  const previousHigh = 9950;
  const volume = 30000;
  const average = 15000;
  const technical = last > previousHigh && volume >= 1.5 * average;
  const signal = 'Der Kurs von ' + eur(last) + ' liegt über dem bisherigen Hoch von ' + eur(previousHigh)
    + '. Das Volumen beträgt ' + volume.toLocaleString('de-DE') + ' Stück gegenüber '
    + average.toLocaleString('de-DE') + ' im Vergleichszeitraum. Gefordert ist mindestens das 1,5-Fache.';
  if (!technical || (useNews && !input.confirmed)) {
    record(signalTime, 'signal', 'SKIP', 'Kein Einstieg', signal + (technical
      ? ' Das technische Signal stimmt, aber der Auftrag bleibt unbestätigt.'
      : ' Das technische Signal reicht nicht aus.'));
    return finish(technical ? 'Kein Kauf. Der Nachrichtenfilter hat das unbestätigte Gerücht ausgesondert.' : 'Kein Kauf. Das technische Signal fehlt.');
  }
  const requested = Math.min(
    Math.floor((RISK - 2 * FEE) / (LIMIT - STOP)),
    Math.floor(POSITION_CAP / LIMIT),
    Math.floor((cash - FEE) / LIMIT)
  );
  const entry = record(signalTime, 'signal', 'BUY', 'Kauflimit für ' + requested + ' Stück',
    signal + (useNews ? ' Der Auftrag ist bestätigt.' : ' Der Nachrichtenfilter ist aus.')
    + ' Kauflimit ' + eur(LIMIT) + ', Ziel ' + eur(TARGET) + ', Stopp ' + eur(STOP)
    + '. Bei Ausführung genau am Stopp ergibt sich für ' + requested + ' Stück ein geplanter Verlust von '
    + eur(RISK) + ' inklusive beider Gebühren. Bei Kurssprüngen kann er höher ausfallen.');

  // Only the volume available at the first qualifying synthetic ask can trade.
  const tick = input.asks.findIndex(price => price <= LIMIT);
  if (tick < 0) {
    record('09:38:00', 'expiry', 'SKIP', 'Kauflimit ohne Ausführung abgelaufen',
      'Der niedrigste angebotene Preis war ' + eur(Math.min(...input.asks)) + '. Er lag über dem Limit von '
      + eur(LIMIT) + '. Es entstanden weder eine Position noch Gebühren.');
    return finish('Das Kauflimit wurde nicht erreicht. Keine Ausführung und keine Kosten.');
  }
  const quantity = Math.min(requested, input.available ?? requested);
  const remaining = requested - quantity;
  function fill(time, side, price, index) {
    cash += (side === 'BUY' ? -1 : 1) * quantity * price - FEE;
    executions.push({
      timestamp: at(time), symbol: SYMBOL, side, quantity, price: price / 100,
      currency: 'EUR', commission: FEE / 100, commission_currency: 'EUR',
      realized_pnl: side === 'SELL' ? (cash - CASH) / 100 : null,
      security_type: 'STK', decision_index: index
    });
  }
  const price = input.asks[tick];
  fill(['09:36:00','09:37:00'][tick], 'BUY', price, entry);
  if (remaining > 0) {
    record('09:37:01', 'partial', 'WAIT', 'Teilausführung für ' + quantity + ' von ' + requested + ' Stück',
      'Zum Limit waren im Test nur ' + quantity + ' Stück verfügbar. Die Regel fordert für die übrigen '
      + remaining + ' Stück eine Stornierung an und wartet auf die Bestätigung. Sie sendet keine zweite Kauforder.');
    record('09:38:00', 'cancel', 'HOLD', 'Stornierung im Test bestätigt',
      'Der lokale Simulator bestätigt die Stornierung von ' + remaining + ' Stück. Der Bestand beträgt '
      + quantity + ' Stück. Nur diese Menge darf die Regel später verkaufen.');
  }
  const targetHit = input.bid >= TARGET;
  if (!targetHit && input.bid > STOP) throw new RangeError('Im Testverlauf fehlt ein Ausstieg.');
  const exit = record('11:15:00', 'exit', 'SELL', targetHit ? 'Kursziel erreicht' : 'Stopp ausgelöst',
    'Der simulierte Geldkurs von ' + eur(input.bid) + (targetHit ? ' erreicht das Ziel.' : ' erreicht die Stoppmarke.')
    + ' Die Regel schließt alle ' + quantity + ' Stück. Die Simulation nimmt eine sofortige vollständige Ausführung zum selben Kurs an.');
  fill('11:15:01', 'SELL', input.bid, exit);
  const gross = quantity * (input.bid - price);
  const partial = remaining ? quantity + ' von ' + requested + ' Stück gekauft, ' + remaining + ' storniert. ' : '';
  return finish(partial + (targetHit ? 'Kursziel erreicht. ' : 'Stopp ausgelöst. ') + eur(gross)
    + ' brutto abzüglich ' + eur(2 * FEE) + ' Gebühren ergeben ' + eur(cash - CASH) + ' netto.');
}

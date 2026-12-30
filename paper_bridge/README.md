# Tagesdaten aus dem ibclient-Paperkonto

Dieser Export liest einen aktuellen Tagesstand aus dem [lokalen Backend des Trading-Agenten](https://github.com/ugur-codeKessel/trading-agent). Er startet keinen Agenten und sendet keine Orders. Benötigt werden Python ab Version 3.11 und die Zeitzonendaten für `America/New_York`. Fehlen sie im Betriebssystem, kannst du sie mit `python3 -m pip install tzdata` ergänzen.

## Aufruf

Starte das Backend auf demselben Rechner und verbinde es mit genau einem IBKR-Paperkonto mit DU-Kennung. Wechsle im Terminal in den Ordner mit dem Exportskript und führe einen der folgenden Befehle aus.

```sh
python3 export_paper.py
python3 export_paper.py --output snapshot.json
python3 export_paper.py --port 8000 --output snapshot.json
```

Der erste Aufruf schreibt JSON auf die Standardausgabe. Die anderen Aufrufe ersetzen die angegebene Datei erst nach einem erfolgreichen Abruf. Bei Fehlern endet das Programm mit Code 1. Eine vorhandene Datei bleibt in diesem Fall unverändert. Prüfe deshalb immer den Zeitstempel `captured_at` und den Rückgabecode. Für eine Monatsübersicht müssen die Tagesstände separat gespeichert werden. Das Skript richtet keinen Zeitplan ein.

## Daten und Grenzen

- Der Export greift ausschließlich per HTTP GET auf `127.0.0.1` zu. Er folgt keinen Weiterleitungen, liest keine Zugangsdaten und verwendet keinen Proxy. Der Standardport ist 8000.
- `/health` muss vor und nach dem Abruf denselben New Yorker Kalendertag, dasselbe einzelne DU-Konto, eine gesunde Verbindung und `paper_trading` bestätigen. Bei fehlender Verbindung, gemischten Konten oder widersprüchlichen Daten bricht der Export ab.
- `daily_pnl` übernimmt den Tageswert des gesamten Paperkontos aus `/account/pnl`. Die Basiswährung stammt aus `NetLiquidation` in `/account/profile`. Realisierte und unrealisierte Werte können sich auf andere Zeiträume beziehen. Sie werden nicht zum Tageswert addiert. Die Beträge lassen sich keinem einzelnen Agenten zurechnen.
- `positions` enthält die Mengen aus `/positions/`. Bei Optionen und Futures hilft `local_symbol` beim Unterscheiden der Kontrakte. Ohne übermittelte Instrumentenwährung bleibt diese leer.
- `executions` enthält die vom Broker gemeldeten simulierten Ausführungen aus `/orders/executions` für das gesamte Paperkonto. Das Zeitfenster reicht von Mitternacht in New York bis zum nächsten Tageswechsel. Der Abruf erfasst nur die Ausführungen, die TWS oder IB Gateway zur Verfügung stellt. Eine leere Liste zeigt an, dass der Abruf für diesen Tag keine Ausführungen geliefert hat.
- Mehrere Teilausführungen einer Order bleiben getrennt. Der Export entfernt Wiederholungen derselben Ausführungskennung und berücksichtigt die höchste Revision bei vierteiligen IBKR-Kennungen. Widersprüchliche Daten zur selben Kennung brechen den Export ab. Ausführungs-, Order-, Client- und Kontokennungen verbleiben auf dem lokalen Rechner.
- `price` ist der Ausführungskurs in `currency`. `commission` und `commission_currency` geben die gemeldete Gebühr und ihre Währung an. `realized_pnl` ist der gemeldete realisierte Betrag dieser Ausführung. Gebühren und realisierte Beträge können zeitversetzt erscheinen. Fehlende Werte bleiben leer. Der Export rechnet keine Währungen um und zieht Gebühren nicht erneut ab.
- `decision_index` verweist auf den passenden Eintrag in `decisions` desselben Berichts, beginnend bei 0. Nur ein eindeutig zugeordneter Aktieneinstieg von Agent Desk oder Release Reader erhält einen Verweis. Geprüft werden Order- und Clientkennung, Agentenkennzeichen, Symbol, Handelstag, Zeitpunkt und gegebenenfalls Handelsrichtung. Bei einer manuellen Order, einem Ausstieg oder einer unklaren Zuordnung bleibt der Verweis leer.
- `model_cost_usd` übernimmt die vom Journal ausgewiesenen täglichen KI-Kosten in US-Dollar. Fehlt der Wert, bleibt er leer. Diese Kosten sind separat vom Handelsergebnis zu betrachten.
- `decisions` enthält ausschließlich das Journal des aktuellen New Yorker Tages aus `/agents/decisions?day=YYYY-MM-DD`. `action` gibt die Entscheidung des Agenten wieder. Eine Ausführung beim Broker geht daraus nicht hervor. `reason` und `title` übernehmen Begründung und Überschrift mit Längenbegrenzung und Filterung. Bei Fehlern ohne Entscheidung entfällt der interne Fehlertext. `horizon_days` bezeichnet den geplanten Zeithorizont in Handelstagen.
- `null` bedeutet, dass ein Wert fehlt oder nicht eindeutig bestimmt werden konnte. Die dokumentierte Journalantwort enthält üblicherweise weder Quellenlink noch Agentenname. `market_data_live` beschreibt den allgemeinen Datenfeed des Backends. Einzelne Kurse können trotzdem verzögert sein.
- Der Export enthält weiterhin sensible Informationen über Positionen, Ergebnisse und Entscheidungen. Speichere die Datei lokal außerhalb öffentlicher Verzeichnisse und Git-Repositories. Behandle alle Nachrichtentexte beim Anzeigen als Text, niemals als ausführbaren HTML-Code.

## Tests

```sh
python3 -B -m unittest -v
```

Die Tests verwenden ausschließlich lokale Testdaten und einen kurzzeitig gestarteten Testserver auf dem Loopback-Interface. Sie prüfen das Datenformat, die Kontoprüfungen, die Begrenzung auf GET und das Verhalten bei Fehlern. Ein Test mit einem verbundenen IBKR-Paperkonto steht noch aus.

Die Felder orientieren sich am [Verbindungsstatus](https://github.com/ugur-codeKessel/trading-agent/blob/main/backend/app/api/health.py), den [Orderausführungen](https://github.com/ugur-codeKessel/trading-agent/blob/main/backend/app/services/order_service.py), dem [Journal](https://github.com/ugur-codeKessel/trading-agent/blob/main/backend/app/services/agent_service.py) und der [IBKR-Dokumentation zu Ausführungskennungen](https://www.interactivebrokers.com/docs/tws-api/ref/execution).

## Optionaler Upload in das private Portal

`publish.py` liest beim Aufruf einen frischen Bericht in Version 2 über dasselbe lokale Backend und sendet ihn unmittelbar an `https://codekessel-trading-agent.vercel.app/api/report`. Damit verlassen Positionen, simulierte Ausführungen, Gebühren, Modellkosten, Gewinne, Verluste und Texte der Agentenentscheidungen den lokalen Rechner. Das reine Exportskript bleibt lokal. Der Upload legt keine Datei an und nimmt keine alten Berichte im Format 1 entgegen.

Stelle das im Portal eingerichtete Upload-Token über die Umgebungsvariable `PAPER_UPLOAD_TOKEN` bereit. Verwende dafür die Geheimnisverwaltung des Betriebssystems oder eine verdeckte Eingabe im Terminal. Schreibe den Wert weder in eine Datei noch in die Kommandozeile. Die folgenden Befehle setzen eine bereits konfigurierte Umgebungsvariable voraus.

```sh
python3 publish.py
python3 publish.py --interval 900
```

Der erste Aufruf überträgt genau einen Bericht. Der zweite überträgt sofort einen Bericht und ruft danach alle 15 Minuten neue Daten ab, solange der Prozess läuft. Das Mindestintervall beträgt 300 Sekunden. Strg+C beendet die Wiederholung. Für einen abweichenden lokalen Backend-Port verwende etwa `--port 8020`.

Mit `--origin https://portal.example.org` lässt sich das Ziel für eine eigene Installation ausdrücklich wechseln. Verwende diese Option ausschließlich für ein eigenes, vertrauenswürdiges Portal, da auch das Upload-Token dorthin gesendet wird. Die Adresse darf nur HTTPS, einen Hostnamen und optional eine Portnummer enthalten. Der Pfad bleibt immer `/api/report`.

Der Aufruf akzeptiert ausschließlich HTTP 201 als Erfolg. Er prüft das TLS-Zertifikat und folgt keinen Weiterleitungen. Er verwendet weder Systemproxies noch Cookies. Bei einem abgelehnten Token oder einer Weiterleitung endet auch der Intervallbetrieb. Bei fehlenden lokalen Daten und vorübergehenden Verbindungsfehlern wartet der Intervallbetrieb bis zum nächsten regulären Abruf. Es gibt keine Warteschlange gespeicherter Berichte.

Die Upload-Tests ersetzen die HTTPS-Verbindung durch eine lokale Testattrappe. Sie senden keine Berichte an das Portal.

# Tagesdaten aus dem ibclient-Paperkonto

Dieser Export liest einen aktuellen Tagesstand aus dem lokalen [ibclient-Backend](https://github.com/kevincong/ibclient). Er startet keinen Agenten und sendet keine Orders. Für den Export genügt Python ab Version 3.11 ohne zusätzliche Pakete.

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
- `decisions` enthält ausschließlich das Journal des aktuellen New Yorker Tages aus `/agents/decisions?day=YYYY-MM-DD`. `action` gibt die Entscheidung des Agenten wieder. Eine Ausführung beim Broker geht daraus nicht hervor. `reason` und `title` übernehmen Begründung und Überschrift mit Längenbegrenzung und Filterung. Bei Fehlern ohne Entscheidung entfällt der interne Fehlertext. `horizon_days` bezeichnet den geplanten Zeithorizont in Handelstagen.
- `null` bedeutet, dass ein Wert fehlt oder nicht eindeutig bestimmt werden konnte. Die dokumentierte Journalantwort enthält üblicherweise weder Quellenlink noch Agentenname. `market_data_live` beschreibt den allgemeinen Datenfeed des Backends. Einzelne Kurse können trotzdem verzögert sein.
- Der Export enthält weiterhin sensible Informationen über Positionen, Ergebnisse und Entscheidungen. Speichere die Datei lokal außerhalb öffentlicher Verzeichnisse und Git-Repositories. Behandle alle Nachrichtentexte beim Anzeigen als Text, niemals als ausführbaren HTML-Code.

## Tests

```sh
python3 -B -m unittest -v
```

Die Tests verwenden ausschließlich lokale Testdaten und einen kurzzeitig gestarteten Testserver auf dem Loopback-Interface. Sie prüfen das Datenformat, die Kontoprüfungen, die Begrenzung auf GET und das Verhalten bei Fehlern. Ein Test mit einem verbundenen IBKR-Paperkonto steht noch aus.

Die Felder orientieren sich an der [API-Übersicht](https://github.com/kevincong/ibclient/blob/main/docs/api.md), an [Health](https://github.com/kevincong/ibclient/blob/main/backend/app/api/health.py) und an der [Journalimplementierung](https://github.com/kevincong/ibclient/blob/main/backend/app/services/agent_service.py).

## Optionaler Upload in das private Portal

`publish.py` liest beim Aufruf einen frischen Bericht über dasselbe lokale Backend und sendet ihn unmittelbar an `https://codekessel-trading-agent.vercel.app/api/report`. Damit verlassen Positionen, Gewinne und Verluste sowie Texte der Agentenentscheidungen den lokalen Rechner. Das reine Exportskript bleibt lokal. Der Upload legt keine Datei an.

Stelle das im Portal eingerichtete Upload-Token über die Umgebungsvariable `PAPER_UPLOAD_TOKEN` bereit. Verwende dafür die Geheimnisverwaltung des Betriebssystems oder eine verdeckte Eingabe im Terminal. Schreibe den Wert weder in eine Datei noch in die Kommandozeile. Die folgenden Befehle setzen eine bereits konfigurierte Umgebungsvariable voraus.

```sh
python3 publish.py
python3 publish.py --interval 900
```

Der erste Aufruf überträgt genau einen Bericht. Der zweite überträgt sofort einen Bericht und ruft danach alle 15 Minuten neue Daten ab, solange der Prozess läuft. Das Mindestintervall beträgt 300 Sekunden. Strg+C beendet die Wiederholung. Für einen abweichenden lokalen Backend-Port verwende etwa `--port 8020`.

Mit `--origin https://portal.example.org` lässt sich das Ziel für eine eigene Installation ausdrücklich wechseln. Verwende diese Option ausschließlich für ein eigenes, vertrauenswürdiges Portal, da auch das Upload-Token dorthin gesendet wird. Die Adresse darf nur HTTPS, einen Hostnamen und optional eine Portnummer enthalten. Der Pfad bleibt immer `/api/report`.

Der Aufruf akzeptiert ausschließlich HTTP 201 als Erfolg. Er prüft das TLS-Zertifikat und folgt keinen Weiterleitungen. Er verwendet weder Systemproxies noch Cookies. Bei einem abgelehnten Token oder einer Weiterleitung endet auch der Intervallbetrieb. Bei fehlenden lokalen Daten und vorübergehenden Verbindungsfehlern wartet der Intervallbetrieb bis zum nächsten regulären Abruf. Es gibt keine Warteschlange gespeicherter Berichte.

Die Upload-Tests ersetzen die HTTPS-Verbindung durch eine lokale Testattrappe. Sie senden keine Berichte an das Portal.

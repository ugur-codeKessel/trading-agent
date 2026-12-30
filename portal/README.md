# Trading Agent auf Vercel

Dieses Portal veröffentlicht ausschließlich die Weboberfläche und zwei Serverfunktionen. Der Quellordner für das Deployment ist `portal/`. Das ursprüngliche ibclient-Backend bleibt auf einem separaten Rechner. Es darf nicht direkt aus dem Internet erreichbar sein. Die Zugangsprüfung des Portals schützt keine Dienste, die neben dem Portal freigegeben werden.

## Zugang

Im Google Cloud-Projekt einen OAuth-Webclient für diese Anwendung einrichten. Für eine Produktionsdomain wie `https://codekessel-trading-agent.vercel.app` ist diese Basis-URL der autorisierte JavaScript-Ursprung. Die vollständige Weiterleitungsadresse lautet `https://codekessel-trading-agent.vercel.app/api/auth`. Nur die vereinbarten Konten als Testnutzer zulassen, falls die Anwendung im Testmodus ist. Der Webclient benötigt hier kein Client-Secret. Im Google-Fenster wählt der Nutzer sein Konto. Das Portal sendet die Google-Antwort an seine eigene Domain. Der Server vergleicht den zufälligen Anmeldewert im signierten Google-Token mit dem Wert der laufenden Browsersitzung. Bereits geöffnete ältere Seiten können weiterhin den abgesicherten Formular-POST verwenden.

In den Produktionseinstellungen des Projekts auf Vercel einrichten und danach neu deployen. Keine dieser Variablen gehört ins Repository oder in Frontend-Builds.

| Variable | Verwendung |
| --- | --- |
| GOOGLE_CLIENT_ID | Webclient-ID für genau diese Anwendung |
| ALLOWED_EMAILS | Vollständige Adressen der zugelassenen Google-Konten, mit Komma getrennt |
| ALLOWED_EMAILS_SHA256 | In Vercel Production erforderlicher SHA-256-Prüfwert der kleingeschriebenen, alphabetisch sortierten Adressen, durch Kommas ohne Leerzeichen oder abschließenden Zeilenumbruch getrennt. Bei Änderungen der Freigaben neu berechnen und zusammen mit der Liste aktualisieren. |
| SESSION_SECRET | Unabhängiger, zufälliger Sitzungsschlüssel mit mindestens 32 Byte Entropie |
| BLOB_READ_WRITE_TOKEN | Über den verbundenen privaten Vercel-Blob-Speicher |
| PAPER_UPLOAD_TOKEN | Separater zufälliger Schlüssel für den ausschließlich schreibenden Berichtsexport |

Ohne gültige Google-Konfiguration bleibt das Portal gesperrt. Der Server prüft das Google-Token und die bestätigte E-Mail-Adresse. Für Google Workspace müssen die vollständige Adresse und die von Google bestätigte Unternehmensdomain (`hd`) übereinstimmen. Punkte im Namen bleiben erhalten. Eine einzelne Freigabe erteilt anderen Konten derselben Domain keinen Zugriff. Bei privaten Gmail-Adressen werden gleichwertige Punktschreibweisen und die ältere Endung @googlemail.com berücksichtigt. Bei einer Ablehnung zeigt der Browser ausschließlich die gerade von Google bestätigte Adresse an. Weder diese Adresse noch die Freigabeliste werden im Fehlerprotokoll gespeichert. Plus-Zusätze werden nicht entfernt. Die Sitzung läuft nach acht Stunden ab. Der Berichtsabruf prüft die Freigabe bei jedem Aufruf erneut. Beide zugelassenen Nutzer haben dieselben Leserechte. Der API-Schlüssel für den Upload gewährt keinen Lesezugang. Wechselt die Produktionsdomain, müssen die Google-Einstellungen und das Upload-Ziel gemeinsam aktualisiert werden.

## Betrieb und Grenzen

Über **Beispiel ausprobieren** lässt sich ein fiktiver Handelstag im Browser nachvollziehen. Sechs feste Szenarien zeigen unter anderem veraltete Kurse, ein unerreichtes Limit und eine Teilausführung. Der Vergleich variiert nur den Nachrichtenfilter. Die Seite arbeitet dafür ohne Modellaufruf und Brokerzugang. Die Daten bleiben getrennt von den Tagesberichten. Das Beispiel prüft weder die Verbindung zu IBKR noch die Wirksamkeit einer Handelsstrategie.

1. TWS im Paper-Modus oder ein geeignetes Paper-Gateway und ibclient mit einem einzelnen DU-Testdepot auf einem getrennten Rechner betreiben. Den KI-Agenten und seine Datenquellen dort konfigurieren. Die einzelnen ibclient-Strategien sind experimentell. Für die [lokale Vorprüfung](../ops/README.md) genügt Lesezugriff.
2. Den [Export](../paper_bridge/README.md) aktivieren. Vor dem ersten Upload Zielhost und Betriebsart prüfen. Das Portal kann weder den Rechner starten noch die Anmeldung bei IBKR übernehmen.
3. Der Server akzeptiert nur aktuelle Testberichte, keine Aufträge. Pro New Yorker Handelstag bleibt der letzte Stand unter einem privaten Objektschlüssel erhalten. Die Oberfläche zeigt bis zu 31 Tage. Ältere Dateien werden nicht automatisch gelöscht. Die Zeiten im Journal sind Börsenzeiten in New York.
4. Das Portal liest die Formate 1 und 2. Ab Version 2 zeigt es auch die gemeldeten Ausführungen, deren Gebühren und die separaten KI-Kosten. Eindeutige Aktieneinstiege verweisen auf eine Entscheidung im selben Bericht. Das Ergebnis gehört zum gesamten Testdepot. Eine Zuordnung der Rendite zu einzelnen Meldungen ist noch nicht umgesetzt.

Die 31-Tage-Ansicht startet keine Simulation. Das Portal schaltet nie automatisch in den Echtgeldbetrieb. Das ursprüngliche Projekt enthält daneben separate Orderwege. Deshalb keine Echtgeldzugänge auf dem Testrechner hinterlegen.

## Tests und Veröffentlichung

Im Verzeichnis `portal` mit Node 22 erst `npm ci`, dann `npm test` ausführen. Die Tests simulieren Google und Blob. Im Ordner `paper_bridge` mit Python ab 3.11 `python3 -m unittest` ausführen. Danach in Vercel nur das Verzeichnis `portal` bauen. Der statische Ausgabeordner ist `public`. Bei manuellem Deployment werden spätere Git-Commits erst durch ein weiteres Deployment wirksam.

Nach dem Deployment den Abruf von `/api/report` ohne Sitzung prüfen (HTTP 401), danach die Anmeldung mit freigegebenem sowie mit fremdem Testkonto und den ersten echten Paper-Bericht verifizieren.

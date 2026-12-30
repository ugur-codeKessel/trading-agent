# IBKR-Paperhost unter Linux

Die Vorprüfung liest nur lokale Daten. Der optionale Dienst sendet den aktuellen Paperbericht sofort und danach etwa alle 15 Minuten per HTTPS an das [private Portal](https://codekessel-trading-agent.vercel.app). Er startet weder Broker noch KI und erteilt keine Orders. Die Befehle gehen von einem Checkout in `~/trading-agent`, Python ab 3.11 unter `/usr/bin/python3` und systemd mit `systemd-creds --user` aus.

## 1. Lokalen Rechner vorbereiten

Melde dich in TWS oder IB Gateway ausdrücklich im Modus **Paper Trading** an. Bestätige angeforderte Sicherheitsabfragen selbst. Erlaube die API nur für lokale Verbindungen, für reinen Berichtsbetrieb mit Schreibschutz. Starte ibclient auf demselben Rechner und binde ihn ausschließlich an `127.0.0.1:8000`. Bei Docker darf die Portfreigabe nur auf der Loopback-Adresse des Hosts liegen. Keine Portweiterleitung oder öffentliche Freigabe. Prüfe bei Verbindungsverlust zuerst die IBKR-Anmeldung.

Die [Agentenkonfiguration](../backend/agents/README.md) liegt beim Backend. Für KI und SEC sind dort `ANTHROPIC_API_KEY` oder die Anmeldung über `ant auth login` sowie `SEC_USER_AGENT` mit Name und Kontaktadresse vorgesehen. Halte die Konfiguration aus Git und aus dem Exportdienst heraus. Die KI kann Kosten verursachen. Die Agenten haben eigene Orderfunktionen, die diese Anleitung nicht einschaltet.

## 2. Token verschlüsseln und nur lokal prüfen

Gib das zum Portal gehörende `PAPER_UPLOAD_TOKEN` verdeckt ein. Verwende einen eigenen Linux-Benutzer für den Paperbetrieb. Keine Schlüssel in Quelltext, Befehlsargumenten oder Systemprotokollen hinterlegen. Der Benutzer muss seinen eigenen Prozessen vertrauen, weil der Exporter das entschlüsselte Token zur Laufzeit als Umgebungsvariable benötigt.

```bash
cd ~/trading-agent
umask 077
set -o pipefail
install -d -m 700 ~/.config/paper-export
cred="$HOME/.config/paper-export/paper-upload.cred"
systemd-ask-password -n 'Upload-Token' | systemd-creds encrypt --user --name=paper-upload - "$cred"
systemd-creds decrypt --user --name=paper-upload "$cred" - | /usr/bin/python3 -B ops/preflight.py --token-stdin --backend-env backend/.env
```

Der letzte Befehl übergibt den Klartext ausschließlich in der Pipe. Bei bereits gesetzter Umgebungsvariable genügt `python3 -B ops/preflight.py`. Die optionale Backend-Datei wird nur auf zwei einfache Zuweisungen geprüft. Variablen der aktuellen Shell haben Vorrang. Die Vorprüfung sendet keine Daten ans Portal oder an KI-Anbieter.

**STOPP** bedeutet, dass die lokale Exportprüfung fehlschlug. Bei Erfolg ist der Rückgabecode 0. Hinweise auf fehlende Kurse, KI oder Nachrichten blockieren den Export nicht. Ein sichtbarer Schlüssel belegt keine erfolgreiche KI-Anfrage. Der SEC-Status beruht auf dem letzten gemeldeten Abruf des Backends. Ein leerer Entscheidungstag ist möglich. Erst HTTP 201 beim tatsächlichen Upload bestätigt die Annahme durch das Portal.

## 3. Optional den Versand aktivieren

Prüfe vor dem Start das Ziel in `paper_bridge/publish.py` und den [Inhalt des Berichts](../paper_bridge/README.md). Auch im Testbetrieb verlassen Depotstände, Ausführungen und Entscheidungstexte den Rechner. Passe bei anderem Projektpfad `WorkingDirectory` in der installierten Unit vor dem Start an. Für einen abweichenden Port erhalten Vorprüfung und Exporter denselben Parameter `--port`.

```bash
install -Dm600 ops/paper-export.service ~/.config/systemd/user/paper-export.service
systemctl --user daemon-reload
systemctl --user enable --now paper-export.service
journalctl --user -u paper-export.service -n 15 --no-pager
```

Der Dienst startet mit der Benutzersitzung. Nach einem unerwarteten Prozessabbruch versucht systemd den Neustart nach 30 Sekunden. Bei fehlender Verbindung versucht der Exporter den nächsten regulären Abruf. Bei abgewiesenem Token, Weiterleitung oder TLS-Fehler stoppt er. Nach Korrektur startet ihn `systemctl --user restart paper-export.service` erneut. Nach einem Rechnerneustart Anmeldung, Gateway und Backend prüfen. Zum Abschalten dient `systemctl --user disable --now paper-export.service`.

Die Offline-Tests laufen aus dem Projektordner mit `python3 -B -m unittest -v ops.test_preflight`.

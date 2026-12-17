# Zählerstand-Server auf dem QNAP (Container Station)

Zwei Container: der Zähler-Server (Node) und Ollama (lokales Bildmodell). Keine Cloud, keine Kosten.
Beim Start lädt der Server-Container `server.js` und `index.html` aus diesem Repo. Es müssen keine Dateien auf das NAS kopiert werden.

## Einrichtung

1. Container Station → **Anwendungen** → **Erstellen**. Name `zaehler`. Den Inhalt von `docker-compose.yml` (in diesem Ordner) einfügen → **Erstellen**.
2. Warten, bis beide Container laufen (beim ersten Mal werden Images geladen).
3. Einmalig das Modell laden: Container `zaehler-ollama` → Terminal → `ollama pull qwen2.5vl:3b`.
4. App öffnen: `http://<NAS-IP>:3000`.

## Fotos im Hintergrund erkennen

„Fotos hinzufügen“ → bei der Frage **OK** wählen. Die Fotos werden hochgeladen und der Server erkennt sie nacheinander im Hintergrund (auch wenn du die App schließt). Oben erscheint die Leiste „📥 n zum Prüfen“. Dort tippst du später auf die Ergebnisse, vergleichst jeden Wert mit dem Foto und speicherst oder verwirfst ihn. Die Aufträge liegen in `daten/jobs.json` und überstehen einen Neustart.

## Sicherheit / Zugriff aus dem Internet

- Im Compose steht `APP_PASSWORD`. Ist es gesetzt, verlangt der Server überall eine Anmeldung (Login-Seite, Sitzung 30 Tage, Cookie `HttpOnly`/`SameSite=Strict`). Nach 5 falschen Versuchen wird die Adresse 15 Minuten gesperrt, danach länger. Schreibende Anfragen von fremden Webseiten werden abgelehnt.
- **Ohne HTTPS nie ins Internet stellen.** Das Passwort würde sonst unverschlüsselt übertragen. Zugriff nur über VPN oder über einen Tunnel/Reverse-Proxy mit HTTPS.
- Steht ein Proxy davor: `TRUST_PROXY: "1"` und die Port-Zeile auf `127.0.0.1:3000:3000` ändern, damit der Proxy die einzige Tür ist.
- Anmeldung mit Benutzername und Passwort. Der Verwalter (`ADMIN_USER`, Passwort `APP_PASSWORD`) legt in der App unter Daten → Benutzer verwalten weitere Benutzer an. Alle haben die gleichen Rechte, nur der Verwalter verwaltet Benutzer.
- Passwörter der Benutzer liegen nur als scrypt-Hash in `daten/users.json`. Ändert sich ein Passwort, werden dessen Sitzungen ungültig.
- Passwort des Verwalters ändern = der Verwalter wird überall abgemeldet.
- Fertige Variante mit Caddy als HTTPS-Proxy: `docker-compose-internet.yml` (Domain = MyFRITZ!-Adresse; FRITZ!Box leitet extern 80 → NAS 8180 und extern 443 → NAS 8543 weiter).

## Aktualisieren

Container `zaehler-server` neu starten, dann holt er die neueste `server.js` und `index.html` aus dem Repo.

## Daten

Alle Daten liegen im Docker-Volume `zaehler_app` (`daten/daten.json`, plus tägliche Kopien). Backup: in der App „Daten“ → „Komplett-Backup“.

## Foto-Ordner automatisch durchsuchen

Mit `PHOTO_DIR` beobachtet der Server einen Foto-Ordner (nur lesend eingebunden) und sucht Zählerfotos.
- Vorfilter: Texterkennung (Tesseract) findet eine bekannte Zählernummer im Foto (ein verlesenes Zeichen wird toleriert). Nur Treffer gehen an das Modell.
- Treffer landen in der normalen Warteschlange und danach in der Prüfliste der App.
- `PHOTO_SINCE` (Standard 2025-01-01) legt fest, ab welchem Datum geprüft wird. Das Datum kommt aus dem Dateinamen (`JJJJ-MM-TT …`), sonst aus dem Änderungsdatum.
- Neueste Fotos zuerst. Der erste Durchlauf über mehrere tausend Fotos dauert Stunden, läuft aber mit niedriger Priorität im Hintergrund. Was geprüft wurde, steht in `daten/fotoscan.json`; Fotos werden nie doppelt geprüft.
- Schon erfasst: Gibt es für den erkannten Zähler am Fototag (±1 Tag) bereits einen Stand, wird das Foto übersprungen und taucht nicht in der Prüfliste auf.
- Ausschnitt: Mit ImageMagick dreht der Server jedes Foto richtig (EXIF), verkleinert es für die Suche und schneidet den Zähler um die Seriennummer herum vergrößert aus. Das Modell liest dann nur diesen Ausschnitt, genau für diesen Zähler. Fehlt ImageMagick, nutzt er das ganze Foto.
- Ordner mit `@` oder `.` am Anfang (z. B. `@Recycle`) werden übersprungen. Es werden nur JPG-Dateien gelesen.

## Sicherung, Erinnerung, Kosten

- **Sicherung:** Mit `BACKUP_DIR` kopiert der Server täglich (ab 3 Uhr) `daten.json`, `users.json` und `fotoscan.json` in einen Ordner `zaehler-JJJJ-MM-TT`. Es bleiben die letzten 30 Stände (`BACKUP_KEEP`). Der Verwalter kann in der App unter Daten → „Jetzt sichern“ auslösen. Einspielen: die Dateien aus dem gewünschten Ordner in das Datenverzeichnis des Containers zurückkopieren.
- **Erinnerung:** Mit `NTFY_URL` (z. B. `https://ntfy.sh/ein-langer-geheimer-name`) sendet der Server am 1. und 5. des Monats (`REMIND_DAYS`) eine Nachricht aufs Handy, wenn für den Monat noch keine Zählerstände erfasst sind. Dazu die kostenlose App „ntfy“ installieren und dasselbe Thema abonnieren. In der App erscheint außerdem ein Hinweis oben, solange der Monat leer ist.
- **Kosten:** Unter „Zähler“ trägt man mit 💶 einen Preis pro Einheit ein. Danach zeigt die App Kosten je Zähler, je Monat und im Jahresvergleich. Unter Daten → „Bericht“ gibt es die Jahresübersicht zum Drucken/als PDF und als CSV.

## Weitere Anwendungen über Subdomains (Internet-Variante)

Der Proxy kann weitere Anwendungen auf dem NAS unter eigenen Subdomains veröffentlichen, jeweils mit eigenem HTTPS-Zertifikat:
- `FOTO_DOMAIN` → Immich auf `NAS_IP:2283`
- `BAU_DOMAIN` → Baustellen-Verwaltung auf `NAS_IP:BAU_PORT`, mit zusätzlichem Passwortschutz (`BAU_USER`/`BAU_PASSWORT`, `AUS` = ohne)
Beim Domain-Anbieter für jede Subdomain einen CNAME auf die Hauptdomain anlegen. Die FRITZ!Box-Portfreigaben bleiben unverändert.

## Zählerfotos über Immich finden

Mit `IMMICH_URL` und `IMMICH_API_KEY` fragt der Server Immich nach Fotos, deren Texterkennung (OCR) eine Zählernummer enthält, statt den Foto-Ordner selbst zu durchsuchen.
- Treffer werden mit den OCR-Texten von Immich nachgeprüft (höchstens ein Zeichen Abweichung), das Original geladen, gedreht und um die Seriennummer herum ausgeschnitten, dann wie gewohnt in die Warteschlange gestellt.
- Schon erfasste Stände (Zähler + Tag ±1) werden übersprungen.
- Gefundene Zählerfotos kommen in Immich in das Album `IMMICH_ALBUM` (Standard „Zähler“) und werden archiviert (`IMMICH_ARCHIVE`, „0“ = nicht).
- API-Schlüssel mit den Rechten: asset.read, asset.view, asset.download, asset.update, album.read, album.create, albumAsset.create (oder „Alle“). Ohne asset.view lädt die App für die eigene Prüfung das Originalfoto (langsamer).
- Immichs eigene Texterkennung übersieht Zählernummern oft (Standard: kleines Bild, Mindestsicherheit 0,8). Deshalb holt die App zusätzlich über die Bildsuche von Immich Fotos, die nach Zähler aussehen (`IMMICH_SMART`, Begriffe mit `|` getrennt; `IMMICH_SMART_MAX` Fotos je Begriff, Standard 300, „0“ = aus) und liest sie mit der eigenen Texterkennung (Container „ocr“, `OCR_URL` nötig). Jedes Foto wird nur einmal geprüft; der erste Durchlauf kann einige Stunden dauern. Bildschirmfotos (PNG) werden übersprungen.
- Neue Fotos erscheinen erst, wenn Immich sie eingelesen und die Texterkennung durchlaufen hat.

## Erkennungswörter

Ist die Zählernummer auf dem Foto nicht lesbar, sucht der Server zusätzlich nach Erkennungswörtern (z. B. Hersteller). Ohne eigene Angabe werden Markenwörter aus dem Zählernamen genommen (z. B. „Aquamess“, „Optiline“, „Iskra“, „Honeywell“). In der App unter Zähler → Ändern lassen sich eigene Wörter festlegen.
- Passt ein Wort nur zu einem Zähler, wird um das Wort herum ausgeschnitten.
- Passt es zu mehreren (Kalt-/Warmwasser „Optiline“), bekommt das Modell das ganze Foto und ordnet selbst zu (Farbe, Nummer).
- Bei der Nummer ist ein verlesenes Zeichen erlaubt, außer die gelesene Zahl ist genau die Nummer eines anderen Zählers. Ist eine verlesene Nummer mehrdeutig, entscheidet das Modell.
- Im Ordner-Modus werden quer liegende Fotos ohne Treffer zusätzlich um 90°/270° gedreht gelesen.

## Proxy als eigene Anwendung

`nas/docker-compose-proxy.yml` ist ein eigenständiger Caddy für alle Anwendungen auf dem NAS (Zähler-App, Immich, weitere). Er erstellt das Docker-Netz `proxy-netz`; Anwendungen, die sich dort anhängen (`networks: [default, proxy-netz]` plus `proxy-netz: external: true`), erreicht er direkt per Containername. Sonst nimmt er die NAS-Adresse oder `host.docker.internal`. So läuft der Proxy weiter, wenn eine einzelne Anwendung angehalten wird. Reihenfolge: zuerst den Proxy anlegen, dann die anderen Anwendungen ans Netz hängen.

## Schnelle Erkennung (RapidOCR)

Der Container `ocr` (python:3.12-slim, RapidOCR mit ONNX) liest Fotos in 1–5 Sekunden. Mit `OCR_URL` nutzt die Zähler-App ihn so:
- Beim Finden eines Zählerfotos (Ordner oder Immich) wird das ganze Foto gelesen; Immich liefert seine eigene Texterkennung mit.
- Aus allen Zahlen wird der Wert gewählt, der zwischen vorigem und nächstem Stand liegt bzw. zum Verbrauch passt (Obergrenze nach dem höchsten Tagesverbrauch des letzten Jahres, also auch im Winter), mit den üblichen Nachkommastellen des Zählers.
- Passt keine Zahl eindeutig, rechnet wie bisher das große Modell (Ollama). Ohne frühere Ablesung gibt es keine Schnell-Erkennung.
- Erster Start lädt die Python-Pakete (rund 350 MB) in das Volume `zaehler_ocr`.

## Heizungsstrom

Im Reiter „🪵 Holz“ → „✏️ Einkäufe bearbeiten“ → „⚡ Heizungsstrom pro Jahr“: Strompreis und den Gesamtverbrauch der Heizung im Jahr (ein Shelly) eintragen.
Darin enthaltene Pumpen werden herausgerechnet (Leistung W × Stunden pro Tag × Tage oder kWh): WWB-Pumpe → wie die Warmwasserbereitung auf die Parteien aufgeteilt, Heizkreispumpe → nur die Partei dieses Heizkreises.
Der Rest zählt zu den Wärmekosten und wird über den Wärmepreis verteilt. Ein neues Jahr übernimmt die Pumpen des Vorjahres.

### Shelly in einem anderen Haus (Plus/Pro/Gen3)

Beim Gesamtwert „automatisch vom Shelly“ ankreuzen → „Shelly einrichten“ zeigt ein fertiges Skript. Im Shelly unter „Scripts“ einfügen, starten und „Run on startup“ einschalten.
Der Shelly meldet stündlich seinen Zählerstand per HTTPS an `PUBLIC_URL/api/shelly-push`. Gespeichert wird der Stand einmal im Monat (erste Meldung im neuen Monat) oder per „Stand jetzt übernehmen“ im Reiter Holz. Der Schlüssel im Skript erlaubt nur das Abliefern dieses Werts; „Neuer Schlüssel“ macht alte Skripte ungültig. Neustarts des Shelly (Zähler bei 0) werden erkannt.
Für das Jahr wird der gemessene Verbrauch auf 12 Monate hochgerechnet, solange noch nicht das ganze Jahr gemessen ist.

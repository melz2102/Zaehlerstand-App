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

## Aktualisieren

Container `zaehler-server` neu starten, dann holt er die neueste `server.js` und `index.html` aus dem Repo.

## Daten

Alle Daten liegen im Docker-Volume `zaehler_app` (`daten/daten.json`, plus tägliche Kopien). Backup: in der App „Daten“ → „Komplett-Backup“.

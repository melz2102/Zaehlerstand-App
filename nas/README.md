# Zählerstand-Server auf dem QNAP (Container Station)

Zwei Container: der Zähler-Server (Node) und Ollama (lokales Bildmodell). Keine Cloud, keine Kosten.
Beim Start lädt der Server-Container `server.js` und `index.html` aus diesem Repo. Es müssen keine Dateien auf das NAS kopiert werden.

## Einrichtung

1. Container Station → **Anwendungen** → **Erstellen**. Name `zaehler`. Den Inhalt von `docker-compose.yml` (in diesem Ordner) einfügen → **Erstellen**.
2. Warten, bis beide Container laufen (beim ersten Mal werden Images geladen).
3. Einmalig das Modell laden: Container `zaehler-ollama` → Terminal → `ollama pull qwen2.5vl:3b`.
4. App öffnen: `http://<NAS-IP>:3000`.

## Aktualisieren

Container `zaehler-server` neu starten, dann holt er die neueste `server.js` und `index.html` aus dem Repo.

## Daten

Alle Daten liegen im Docker-Volume `zaehler_app` (`daten/daten.json`, plus tägliche Kopien). Backup: in der App „Daten“ → „Komplett-Backup“.

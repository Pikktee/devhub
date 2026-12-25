# devhub - Hinweise für Coding-Agenten

Dieses Repo ist das Werkzeug, das Dev-Server verwaltet. Es hat selbst keinen
Dev-Server.

## Was hier gilt

- **Keine Laufzeitabhängigkeiten.** Node-Standardbibliothek, sonst nichts. Wer
  hier ein Paket hinzufügt, macht das Werkzeug abhängig von genau der Sorte
  Zustand, die es aufräumen soll.
- **UI-Tokens:** [`DESIGN.md`](DESIGN.md) und [`ui/styles/tokens.css`](ui/styles/tokens.css)
  sind die Quelle für Farben, Radien und Typo. Keine neuen Hex-Werte in
  `ui/style.css` oder `ui/app.js`.
- **Bezeichner im Code englisch, Ausgabe an den Menschen deutsch.** CLI-Texte,
  Fehlermeldungen, Kommentare und die Oberfläche sind deutsch.
- **Zustand kommt aus der Messung, nicht aus einer Datei.** Ob etwas läuft,
  entscheidet die Port-Probe. Eine PID-Datei zu einem toten Prozess ist die
  häufigste Lüge in solchen Werkzeugen - dieser Fehler darf nicht zurückkommen.
- **Gestoppt wird die Prozessgruppe**, nie ein einzelner Prozess.
- **Der Hub bleibt auf `127.0.0.1`.** Er zeigt Regeln, Skills und
  Sitzungsspeicher. Die Einstellung `networkAccess` gibt nur die **Dev-Server**
  ins LAN frei, nicht die Oberfläche - das bitte nicht „vereinfachen“. Die Fernbedienung
  (`src/remote.js`) ist ein eigener Eingang: nur Tailnet-Adresse, nur gekoppelte Geräte, nur
  die Aktionen aus ihrer Liste. Nie Dateien, Regeln, Logs oder Einstellungen dort anbieten.
- **Kein Test und kein Probelauf fasst ein echtes Telefon an.** `test/devices.test.js` spielt ein
  `adb` vor. adb und scrcpy sind Programme, die devhub benutzt, wenn sie da sind, keine Abhängigkeiten.
- **`macos/` zeigt nur an.** Regeln stehen im Hub, die App spricht `/api/overview`, `/api/queue`,
  `/api/remote` und `/api/devices`. Keine Swift-Pakete;
  nach einer Änderung `macos/build.sh`.
- **Kommentare erklären, warum**, nicht was. Wenn eine Zeile nur wiederholt, was
  danebensteht, gehört sie weg.

## Prüfen

```bash
npm test
```

Die Tests dürfen weder `~/.config/devhub/registry.json` noch ein Projekt in
`~/Dev` anfassen. Sie setzen `DEVHUB_CONFIG_DIR` und `DEVHUB_STATE_DIR` auf ein
temporäres Verzeichnis, bevor sie Module importieren - deshalb die dynamischen
`await import()` am Dateikopf. Das bitte so lassen.

Beim Ausprobieren an der Oberfläche:

```bash
npm run serve:dev    # Port 4001, eigenes Zustandsverzeichnis
```

Nie die produktive Instanz auf 4000 zum Testen benutzen: sonst bringt man die
PID-Dateien der echten Server durcheinander.

## Was hier nicht hingehört

- Kein Reverse-Proxy, keine `/etc/hosts`-Einträge, kein Root-Prozess.
- Keine Vereinheitlichung fremder Agent-Formate. Der Hub zeigt an, was gilt, und
  schreibt nur zwischen die eigenen Anker.
- Keine Änderung an fremden Projekten außer über `devhub sync`. Einzige Ausnahme:
  `devhub up <worktree> --daten` kopiert ausdrücklich angeforderte Daten aus dem
  Hauptprojekt in einen Worktree. Eine konsistente Kopie einer laufenden
  SQLite-Datenbank (offene WAL) ist fehleranfällig und gehört nicht in jeden
  Agenten. `.env` und Abhängigkeiten richtet devhub dagegen nicht ein, es nennt
  nur die Befehle.

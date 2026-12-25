# devhub

devhub ist ein lokaler Dienst für macOS, dem alle Dev-Server deiner Projekte
gehören. Jedes Projekt bekommt einen festen Port und eine feste Adresse, etwa
`http://maptale.localhost:5123`. Gestartet und gestoppt wird nur über devhub,
egal ob du selbst tippst oder ein Coding-Agent.

![Übersicht: laufende und gestoppte Projekte, darunter eingerückt zwei Git-Worktrees von Nordlicht](docs/uebersicht.png)

## Warum

Ohne zentrale Stelle startet jeder seinen eigenen Server: du im Terminal, Cursor
in seiner Sitzung, Claude Code in einem Worktree. Vite weicht auf 5174 aus, Next
auf 3001, und irgendwann testet jemand gegen den falschen Server. Der Login fehlt,
die Daten sind andere, und alles sieht aus, als liefe es.

devhub hält pro Projekt genau eine Instanz auf genau einer Nummer. Agenten bekommen
eine Regel, die ihnen das eigene Starten verbietet, und den Befehl, den sie
stattdessen nehmen sollen. Arbeitet ein Agent in einem Git-Worktree, bekommt der
Worktree eine eigene Instanz daneben, statt dem Hauptprojekt in die Quere zu kommen.

Brauchst du nicht, wenn du an einem einzigen Projekt arbeitest und nie zwei Leute
oder Agenten gleichzeitig daran sitzen.

## Installation

Voraussetzungen: macOS, Node.js 20 oder neuer, Projekte in einem gemeinsamen
Ordner (Standard `~/Dev`). devhub hat keine npm-Abhängigkeiten.

```bash
git clone https://github.com/Pikktee/devhub.git
cd devhub
node bin/dev.js setup
```

`setup` prüft die Umgebung, legt mit `npm link` die Befehle `devhub` und `dev`
an, installiert den launchd-Dienst (der Hub startet dann bei jeder Anmeldung),
schreibt die globalen Agent-Regeln und den Cursor-Skill. Gibt es `~/Dev` nicht,
fragt es nach. Andere Wurzeln gibst du direkt mit:

```bash
devhub setup --wurzel ~/Code,~/Work
```

Ohne Terminal (in einem Skript) und ohne `~/Dev` bricht setup ab, statt still
einen Ordner anzulegen.

**Nach einem `git pull`** einmal `devhub service install`, sonst läuft der Hub
mit dem alten Code weiter.

## Erste Schritte

```bash
devhub list                 # was liegt unter der Wurzel, was lässt sich starten?
devhub adopt journey        # festen Slot vergeben
devhub up journey           # starten, abgekoppelt von Terminal und Editor
devhub status journey       # Adressen und Ports
open http://devhub.localhost:4000
```

Der Name in Befehlen ist immer der **Ordner** (`journey`). Die Adresse folgt dem
**Anzeigenamen** des Projekts (`maptale.localhost`). devhub liest ihn aus der
README, der `package.json` oder der `devhub.json`. Festlegen kannst du ihn beim
Aufnehmen (`devhub adopt journey --titel Maptale`) oder später in der Oberfläche.

Statt eines Namens geht auch ein Pfad. `devhub status .` meint das Projekt,
in dem du gerade stehst. Ohne Argument gilt ebenfalls das aktuelle Verzeichnis.

## Befehle

| Befehl | Was er tut |
| --- | --- |
| `devhub status [projekt]` | Was läuft, unter welcher Adresse, seit wann, zuletzt benutzt wann |
| `devhub up <projekt>` | Starten. Läuft es schon, passiert nichts |
| `devhub down <projekt>` | Die ganze Prozessgruppe stoppen, `--alle` stoppt alles |
| `devhub restart <projekt>` | Stoppen und neu starten |
| `devhub logs <projekt>` | Ausgabe des Servers, `-f` folgt, `-n 100` mehr Zeilen, `--prozess api` |
| `devhub open <projekt>` | Frontend im Browser, `--finder` zeigt den Ordner |
| `devhub list` | Alle Ordner unter den Wurzeln mit erkanntem Stack |
| `devhub adopt <projekt>` | Slot vergeben. `--profil smoke` für ein zweites Profil |
| `devhub forget <projekt>` | Aus devhub nehmen. Der Slot bleibt gesperrt |
| `devhub ports` | Wer welchen Port hat und was davon belegt ist |
| `devhub doctor` | Doppelte Slots, fremd belegte Ports, Dienst und Hub |
| `devhub sync` | Lokale Agent-Dateien in die Projekte schreiben, `--global` die Regeln |
| `devhub agents [projekt]` | Welche Regeln, Skills und Memories ein Agent dort sieht |
| `devhub link [projekt]` | `AGENTS.md` und `CLAUDE.md` per Symlink verbinden |
| `devhub devices` | Testgeräte: bereit, dunkel, gesperrt oder nicht erreichbar, und wer sie belegt |
| `devhub device <aktion>` | Gerät belegen, freigeben, Schirm aus und an, siehe [Testgeräte](#testgeräte) |
| `devhub run -- <befehl>` | Schweren Lauf anstellen, siehe [Schwere Läufe](#schwere-läufe) |
| `devhub queue` | Was läuft, wer wartet. `first <kennung>` zieht vor, `free <kennung>` gibt den Platz eines hängenden Laufs frei |
| `devhub system` | Prozessor, Arbeitsspeicher, freier Plattenplatz und wer den Rechner gerade beschäftigt |
| `devhub system alerts <programm>` | Warnt über ein eigenes Programm, siehe [Zustand des Rechners](#zustand-des-rechners) |
| `devhub remote` | Bedienung von einem anderen Rechner, siehe [Fernbedienung](#fernbedienung) |
| `devhub service install` | launchd-Dienst (neu) laden, `uninstall` entfernt ihn |

`dev` ist dasselbe wie `devhub`. `devhub help` zeigt alles auf einen Blick.

## Ports und Adressen

Jedes aufgenommene Projekt bekommt einen **Slot** zwischen 10 und 99. Daraus
ergeben sich beide Ports:

| Rolle | Port | Slot 23 |
| --- | --- | --- |
| Frontend | `51NN` | `http://maptale.localhost:5123` |
| Backend | `87NN` | `http://127.0.0.1:8723` |

Ein Slot wird nie wieder vergeben, auch nicht nach `forget`. Ein altes Lesezeichen
öffnet sonst irgendwann ein fremdes Projekt mit fremden Cookies.

macOS löst `*.localhost` ohne `/etc/hosts` und ohne Root auf. Der Port bleibt in
der Adresse, damit Hot Reload funktioniert. Weil jedes Projekt einen eigenen
Hostnamen hat, hat es auch eigene Cookies: zwei Projekte melden sich nicht mehr
gegenseitig ab.

Backends stehen bewusst unter `127.0.0.1`, nicht unter dem Projektnamen:
`localhost` zeigt je nach System auf `::1`, und viele APIs hören nur auf IPv4.
Die richtigen Adressen nennt `devhub status <projekt>` unter „Prozesse“.

Ein zweites Profil (zum Beispiel für Smoke-Tests) bekommt einen eigenen Slot und
die Adresse `maptale-smoke.localhost`.

## Git-Worktrees

Agenten arbeiten oft in Worktrees, etwa unter `<projekt>/.claude/worktrees/<name>`.
Der Server des Hauptprojekts zeigt dort den falschen Code. Deshalb startet
`devhub up .` im Worktree eine **eigene Instanz** daneben:

```
$ cd ~/Dev/nordlicht/.claude/worktrees/export-gpx
$ devhub up .
+ nordlicht@export-gpx aufgenommen · Platz 11 · Ports 5211 / 8811
Fehler: Der Worktree ist noch nicht vorbereitet. devhub richtet ihn nicht selbst ein - einmal ausführen:
  cd ~/Dev/nordlicht/.claude/worktrees/export-gpx && ln -s ../../../.env .env
  cd ~/Dev/nordlicht/.claude/worktrees/export-gpx && npm ci
danach im Worktree erneut: devhub up .
```

devhub richtet den Worktree nicht ein, es sagt nur, was fehlt. Nach den beiden
Befehlen:

```
$ devhub up .
● nordlicht@export-gpx · api → http://127.0.0.1:8811
● nordlicht@export-gpx · web → http://export-gpx.nordlicht.localhost:5211
```

![Detailansicht eines Worktrees: eigener Platz, Branch, Frontend und API mit eigenen Ports](docs/detail.png)

So unterscheidet sich ein Worktree vom Hauptprojekt:

| | Hauptprojekt | Worktree |
| --- | --- | --- |
| Name | `nordlicht` | `nordlicht@export-gpx` |
| Ports | `51NN` / `87NN` | `52NN` / `88NN` |
| Adresse | `nordlicht.localhost:5115` | `export-gpx.nordlicht.localhost:5211` |
| Im lokalen Netz | wenn freigegeben | nie |
| Daten | die eigenen | leer, oder eine Kopie auf Wunsch |

- **Der Name kommt aus dem Branch**, genauer aus dessen letztem Teil:
  `feat/export-gpx` wird zu `export-gpx`, das `worktree-`, das Claude Code
  voranstellt, fällt weg. Ohne Branch (detached HEAD) zählt der Ordnername.
  Einmal vergeben, bleibt die Adresse, auch wenn im Worktree später der Branch
  wechselt.
- **Im Worktree heißt der Name immer `.`**: `devhub status .`, `devhub logs .`,
  `devhub down .`. Wer dort `devhub up nordlicht` tippt, startet das Hauptprojekt;
  devhub warnt dann.
- **Es gibt 20 Worktree-Plätze**, und anders als Slots werden sie wiederverwendet.
  Verschwindet ein Worktree (`git worktree remove`), stoppen `devhub status`,
  `devhub up` und die Übersicht seine Prozesse und geben den Platz frei. Ein
  Worktree auf einem gerade nicht eingehängten Volume zählt nicht als verschwunden.
  Von Hand freigeben: `devhub forget nordlicht@export-gpx`.
- **Ist der Pool voll, weicht der älteste ruhende Worktree.** Claude Code lässt
  erledigte Worktrees liegen; sonst hielten die alle Plätze. Verdrängt wird der
  am längsten nicht gestartete, dessen Ports gerade frei sind. Sein nächstes
  `devhub up .` nimmt ihn neu auf, meist unter derselben Adresse, aber mit
  anderem Port. Erst wenn alle 20 tatsächlich laufen, lehnt devhub ab.
- **Die `.env` wird per Symlink geteilt.** Werte, die im Worktree anders sein
  müssen, etwa eine Datenbank-URL oder die eigene Adresse, gehören in die
  `devhub.json` des Hauptprojekts (siehe unten).
- **Worktrees, die git kennt, die aber noch nie gestartet wurden,** stehen in der
  Übersicht grau unter „Gestoppt“. Ihr Start-Knopf macht dasselbe wie `devhub up .`.
- **Compose-Projekte** lassen sich noch nicht als Worktree starten. Ihre festen
  Ports in der Compose-Datei kollidierten mit dem Hauptprojekt.

### Daten aus dem Hauptprojekt

Ein Worktree startet mit leeren Daten. Brauchst du echte Daten (Konten, Inhalte),
kopiert `devhub up . --daten` sie vorher aus dem Hauptprojekt. Was kopiert wird,
steht in der `devhub.json` des **Hauptprojekts**:

```json
{
  "worktree": {
    "daten": ["server/daten/maptale.db", "server/daten/tours"],
    "env": { "MAPTALE_WEB_URL": "{frontendUrl}" }
  }
}
```

SQLite-Datenbanken kopiert devhub per `VACUUM INTO`. Die Kopie ist vollständig,
auch wenn die Hauptinstanz gerade schreibt. Ordner werden als APFS-Klon angelegt
und kosten deshalb kaum Platz. Ein zweites `--daten` setzt den Worktree auf den
aktuellen Stand zurück; läuft er, wird er dafür gestoppt.

Das ist die einzige Stelle, an der devhub in ein Projekt schreibt. Zeigt ein
Ordner im Worktree per Symlink ins Hauptprojekt, verweigert devhub die Kopie,
statt dort etwas zu überschreiben.

`worktree.env` überschreibt Werte aus der geteilten `.env`. `{frontendUrl}` ist
die Adresse des Worktree-Frontends, weitere Platzhalter stehen unter
[Projekte einrichten](#projekte-einrichten).

## Testgeräte

Telefone sind wie Ports: Es gibt sie nur einmal, und zwei Sitzungen stören sich. devhub zeigt, was an adb
und über Xcode erreichbar ist, und merkt sich, wer ein Gerät gerade benutzt.

```bash
devhub devices                              # Zustand, Belegung und der nötige Handgriff
devhub device claim pixel --notiz "Messung" # für diesen Ordner belegen, 2 Stunden (--stunden 4)
devhub device release pixel                 # freigeben
devhub device check pixel                   # Exit 1, wenn eine andere Sitzung es belegt hat
```

`dunkel` löst ein Befehl, `gesperrt` nur ein Mensch am Gerät, `nicht erreichbar` nur Kabel oder WLAN.
Entsperren kann devhub nicht. Nach einer Pause brauchen iPhone und iPad bis zu 30 Sekunden für die erste Antwort.

**Schirm aus, ohne zu sperren (Android).** Ein Testgerät am Kabel soll wach bleiben, aber nicht leuchten:

```bash
devhub device add xiaomi    # einmalig als Testgerät eintragen
devhub device rest          # Schirm aus, bleibt wach und entsperrt
devhub device ready         # Schirm an; `toggle` wechselt
```

Dafür braucht es [scrcpy](https://github.com/Genymobile/scrcpy) im `PATH` oder unter
`~/.local/share/devhub/scrcpy/` und am Gerät „Aktiv lassen" in den Entwickleroptionen. Nach einem Wackler am
Kabel geht der Schirm von selbst wieder aus, nach zwei Minuten ohne Verbindung nicht mehr. Nur eingetragene
Geräte dürfen dunkel bleiben, denn ein entsperrtes Telefon mit schwarzem Schirm sieht aus wie ein gesperrtes.

**In der Menüleiste.** `macos/build.sh` baut eine kleine App nach `~/Applications` und startet sie (braucht
Xcode). Sie startet und stoppt Server, zeigt schwere Läufe (vorziehen, Platz freigeben) und die Geräte mit
Zustand und Belegung und schaltet den Schirm der Testgeräte. Hat eine Sitzung das Gerät belegt, fragt sie
vorher nach. Telefone fragt sie nur, solange das Fenster offen ist, damit keine Messung gestört wird. Das
Symbol zeigt auch sonst, ob ein schwerer Lauf aktiv ist (Sanduhr) oder devhub nicht antwortet (Warndreieck).
Server stehen mit Laufzeit da, die ältesten zuerst, damit Vergessenes auffällt. Hinter dem Zahnrad: „Beim
Anmelden starten" und die [Fernbedienung](#fernbedienung) mit dem Kopplungscode.

## Schwere Läufe

Mehrere volle Testsuiten oder Renderings zugleich legen den Rechner lahm. Über devhub stellen sie sich an:

```bash
devhub run -- npm test                 # anstellen und starten, sobald er dran ist
devhub queue                           # was läuft, wer wartet
devhub queue first 3fa91c              # diesen Lauf vorziehen
devhub queue free 3fa91c               # ein Lauf hängt: Platz freigeben, ohne ihn zu beenden
```

- **Schwer ist**, was den Rechner länger als etwa eine Minute auslastet. Alles andere läuft ohne Anstellen.
- **Kurze nacheinander, lange nebenher.** Läuft etwas länger als fünf Minuten, etwa ein Film, startet der Nächste
  daneben. Höchstens drei zugleich, und nur, wenn genug Arbeitsspeicher frei ist.
- **Notbremse beim Speicher.** Wird es eng, während mehrere laufen, hält `devhub run` den am längsten laufenden an,
  bis die anderen fertig sind oder wieder genug frei ist. Er verliert nichts, beendet wird nie etwas. Wer sich
  selbst anmeldet (`queue hold`), lässt sich nicht anhalten, zählt aber mit.
- **Fortschritt.** Neben jedem Lauf steht, wie weit er etwa ist und wie lange es noch dauert. Niemand muss dafür etwas tun:
  Schreibt er Zahlen wie `120/480` oder `35 %` in eine Datei, liest devhub dort mit. Sonst zählt, wie lange die letzten Läufe
  mit demselben Namen im selben Projekt gedauert haben. Gibt es beides nicht, steht nur da, seit wann er läuft.
- **Messungen allein.** `devhub run --allein -- <befehl>` wartet, bis nichts anderes läuft, und lässt nichts daneben zu.
  Andere dürfen bis zu einer Stunde vor, danach bleibt der Platz für die Messung frei.
- **Kein Verwalter.** Die Schlange funktioniert auch, wenn der Hub nicht läuft. Stirbt ein Lauf, ist sein Platz
  frei: Gezählt werden nur Prozesse, die es laut `ps` noch gibt (PID und Startzeit).
- **Kein Zeitlimit.** Wer wartet, wartet. `HEAVY_SLOT_HELD=1` vor dem Befehl umgeht die Schlange. devhub setzt die
  Variable selbst für alles, was unter `devhub run` läuft, damit ein Lauf nicht auf sich selbst wartet.
- **Agenten starten solche Läufe im Hintergrund.** Das Warten zählt sonst gegen das Zeitlimit ihres Befehls.

Werkzeuge können sich selbst anmelden: `devhub queue hold <wer>` meldet `wait …`, dann `ok` und hält den
Platz, bis seine Standardeingabe zugeht.

## Zustand des Rechners

`devhub system`, die Übersicht und die Menüleisten-App zeigen, wie es dem Rechner geht: Prozessor (Schnitt der
letzten Minute), verfügbarer Arbeitsspeicher und freier Platz auf den Platten, auf denen Projekte liegen. Darunter
steht getrennt, wer den Prozessor und wer den Arbeitsspeicher braucht. Prozesse werden dem zugeordnet, der sie gestartet hat: einem schweren Lauf, einem Server,
einer Claude-Sitzung oder einer App. Statt `ffmpeg` steht da also der Name der Sitzung.

Gemessen wird alle 15 Sekunden ohne Adminrechte. Der Speicher je Prozess kommt alle
zwei Minuten aus `top` und enthält, was macOS komprimiert oder ausgelagert hat. `ps` ließe das weg. Der Verlauf der letzten Stunde liegt nur im Speicher des Hubs.

**Zuletzt benutzt:** An derselben Messung liest devhub ab, wann ein Server zuletzt etwas zu tun hatte: Sein Log ist
gewachsen, er hat gerechnet (über 5 % eines Kerns), oder eine Verbindung blieb länger als eine Minute offen. Das ist eine
Schätzung: Auch ein vergessener Tab hält eine Verbindung. Stehen im Log Zugriffe, gilt sie rückwirkend, sonst heißt es
„seit mindestens …“, gezählt ab dem ersten Blick. Zusätzlich kostet das ein `stat` je Log und einmal in der Minute
`netstat`. Gestoppt wird nichts von selbst. Der Stand liegt in `~/.local/state/devhub/activity.json`.

**Schwere Läufe** starten erst, wenn mindestens 15 % Arbeitsspeicher verfügbar sind, spätestens aber nach zehn Minuten.
`DEVHUB_MIN_MEMORY` ändert die Grenze, `0` schaltet das Warten ab.

**Warnungen** gehen an ein Programm deiner Wahl: `devhub system alerts ~/bin/melden`. Es bekommt je Meldung ein JSON-Objekt
auf stdin (`key`, `level`, `title`, `text`, `values`, `at`) und beendet sich mit 0, wenn es geklappt hat. Gemeldet wird,
wenn eine Platte unter 20 GB und unter 8 GB fällt (je Stufe einmal) und wenn der Arbeitsspeicher fünf Minuten lang knapp
bleibt (höchstens alle sechs Stunden). `devhub system alerts test` schickt eine Probe, `off` schaltet sie ab.

## Fernbedienung

Der Hub selbst ist nur auf diesem Mac erreichbar. Für eine Oberfläche auf einem anderen Rechner, etwa einem
Heimserver, öffnet devhub auf Wunsch einen zweiten, schmalen Eingang im Tailscale-Netz:

```bash
devhub remote on       # Eingang öffnen, nur auf der Tailscale-Adresse, Port 4010
devhub remote pair     # Code zeigen, um ein Gerät zu koppeln (gilt einmal, 10 Minuten)
devhub remote          # Zustand und gekoppelte Geräte, abmelden mit `unpair <kennung>`
```

| Anfrage | Was sie tut |
| --- | --- |
| `GET /remote/ping` | Antwortet, sonst nichts (ohne Schlüssel) |
| `POST /remote/pair` | `{code, name}` gegen `{token}` tauschen (ohne Schlüssel) |
| `GET /remote/state` | Server und Warteschlange |
| `GET /remote/system` | Zustand des Rechners, Verbraucher, Verlauf der letzten Stunde |
| `GET /remote/devices` | Geräte. iPhone und iPad fehlen, solange `asking` wahr ist. `monitors`: Bildschirme des Macs, `on`, `off` oder `null` |
| `POST /remote/servers/<name>/up`, `down`, `restart` | `{profile}` |
| `POST /remote/queue/<kennung>/first`, `free` | Vorziehen, Platz freigeben |
| `POST /remote/queue/<kennung>/move` | `{before: "<kennung>"}` davor einordnen, ohne `before` ans Ende |
| `POST /remote/devices/<id>/display` | `{display: "on"\|"off", force}` |
| `POST /remote/devices/<id>/screenshot` | Was gerade zu sehen ist: `{jpeg}` in Base64, `{force}` übergeht eine Belegung |
| `POST /remote/monitors` | `{display: "on"\|"off"}` schaltet die Bildschirme des Macs, er selbst bleibt wach |
| `POST /remote/open` | `{port, path}` gegen `{url}`: ein Link zum Ansehen, gilt einmal und eine Minute |
| `POST /remote/unpair` | Das eigene Gerät abmelden |

Alles andere braucht `Authorization: Bearer <token>`. Dateien, Regeln, Logs und Einstellungen gibt es dort nicht.

### Laufende Seiten am Handy ansehen

Solange die Fernbedienung an und ein Gerät gekoppelt ist, bekommt das Frontend jedes laufenden Servers eine
Adresse im Tailnet: `https://<rechner>.<tailnet>.ts.net:2NNNN/`, der gewohnte Port plus 20000. `devhub status <projekt>`
nennt sie unter „am Handy“, das Plugin nennt sie den Sitzungen. Voraussetzung ist https im Tailnet (Tailscale-Verwaltung, DNS).

- **Nur gekoppelte Geräte.** Dev-Server erlauben Anfragen vom eigenen Rechner oft mehr als fremden, etwa Dateien zu
  schreiben. Ohne Zugang geht ein Aufruf deshalb zur Oberfläche (`X-Devhub-App` nennt ihre Adresse); sie holt mit
  `POST /remote/open` einen einmaligen Link, der das Cookie setzt. Link und Cookie gelten nur für diesen einen Server.
  `unpair` sperrt auch hier sofort und beendet binnen einer Sekunde, was noch offen ist.
- **Der Server merkt davon nichts.** Er sieht seine eigene `.localhost`-Adresse, Hot Reload geht durch. Die Herkunft
  fremder Seiten wird nicht übersetzt.
- **Anmeldungen bleiben getrennt.** Alle Server liegen unter einem Rechnernamen, und Cookies gelten je Name, nicht je
  Port. HttpOnly-Cookies tragen deshalb unterwegs den Port im Namen.

### iPhone am Kabel bedienen

Ein iPhone, das am Mac hängt, lässt sich vom Handy aus sehen und bedienen: tippen, wischen, Text eingeben, Home. In der
Oberfläche steht dafür „Bedienen“. Auf dem iPhone läuft währenddessen
[WebDriverAgent](https://github.com/appium/WebDriverAgent), das devhub startet und anderthalb Minuten nach dem letzten
Zuschauer beendet. Es lauscht nur auf dem iPhone selbst, devhub erreicht es durchs Kabel. Zugang haben nur gekoppelte Geräte,
und solange jemand bedient, ist das iPhone belegt.

Einmalig: WebDriverAgent mit `xcodebuild build-for-testing` für das Gerät bauen und den Ordner mit der `.xctestrun` in der
Registry unter `settings.devices.wda` eintragen. Am iPhone muss der Entwicklermodus an sein.

## Die Oberfläche

[http://devhub.localhost:4000](http://devhub.localhost:4000) zeigt alle Projekte
unter den Wurzeln: laufende oben, gestoppte darunter, Ordner ohne Startkommando
eingeklappt am Ende. Worktrees stehen eingerückt unter ihrem Projekt.

- Starten und Stoppen über den Knopf links, alles Weitere im Menü `⋯`.
- Ein Klick auf den Namen öffnet die Detailansicht: Prozesse, Logs, Startkonfiguration
  und der Agent-Kontext, also welche Regeln, Skills und Memories ein Agent in
  diesem Projekt sieht.
- `⌘K` öffnet die Befehlspalette für Projekte und Aktionen.
- **Verlauf** zeigt, was der Hub getan hat. Unter **Einstellungen** stehen Wurzeln,
  Hub-Port, Editor und die Freigabe fürs lokale Netz. Hell und dunkel merkt sich
  der Browser.

Ein geänderter Hub-Port gilt erst nach `devhub service install`.

## Coding-Agenten

Agenten sollen keine Dev-Server starten, sondern devhub benutzen. Dafür sorgen
drei Dinge.

**Globale Regel.** `devhub sync --global` schreibt einen Abschnitt nach
`~/.claude/CLAUDE.md`, `~/.cursor/rules/devhub.mdc` und `~/.codex/AGENTS.md`:
welche Befehle verboten sind, welche stattdessen gelten, und dass im Worktree
`.` statt des Ordnernamens steht. devhub schreibt nur zwischen seine eigenen
Markierungen, der Rest der Dateien bleibt unberührt.

**Lokale Dateien pro Projekt.** `devhub sync` legt in jedem aufgenommenen Projekt
eine Cursor-Regel mit den Ports dieses Rechners und eine `.claude/launch.json` an,
die sich nur an laufende Server hängt und nichts selbst startet. Beide sind per
Markierung in der `.gitignore` ausgenommen und landen nicht im Repo.

**Claude-Code-Mod.** Der Ordner [`claude-mod/`](claude-mod/) ist ein Plugin für
Claude Code (Terminal und Code-Tab der Desktop-App). `setup` und `sync --global`
tragen ihn in `~/.claude/settings.json` ein. Er fragt alle fünf Sekunden den Hub
und ordnet die Sitzung über ihr Arbeitsverzeichnis einem Projekt oder Worktree zu.

| Was | Wirkung |
| --- | --- |
| Band über der Eingabe | Adresse und Zustand der Server, bei Bedarf ein Knopf zum Starten |
| Statuszeile | `devhub ● läuft`, dazu der eigene schwere Lauf: `Lauf wartet, 1 davor` |
| Kontext fürs Modell | Die echten Adressen des Projekts, im Worktree der Hinweis auf `devhub up .` |
| Startsperre | `npm run dev`, `vite`, `next dev` und Verwandte werden abgelehnt, mit dem richtigen Befehl als Antwort |
| Port-Hinweis | Ein Befehl mit einem fremden `localhost`-Port bekommt einen Hinweis, wem der Port gehört |
| Schwere Läufe | Dauern volle Tests oder ein Bau länger als eine Minute, ohne in der Warteschlange zu stehen, folgt ein Hinweis. Der nächste gleiche Lauf der Sitzung muss über `devhub run` |
| Belegte Testgeräte | Hinweis, wenn `adb` oder `devicectl` ein Gerät anfasst, das eine andere Sitzung belegt hat |
| `/devhub` | `up`, `down`, `restart`, `status`, `logs`, `open` für das Projekt, `queue`, `system`, `devices` für den Rechner |
| Tool `mcp__devhub__logs` | Die letzten Fehlerzeilen aller Prozesse |

Die Sperre liest den Befehl wie eine Shell: Steht ein Startbefehl nur in einer Commit-Nachricht, einer Suche
oder einer geschriebenen Datei, passiert nichts. Antwortet kein Hub, bleibt der Mod stumm und sperrt nichts. Wer statt des Mods
den älteren Bash-Hook möchte: `devhub sync --global --ohne-mod --hook`.

Für Cursor installiert `setup` einen Skill nach `~/.cursor/skills/devhub/`
(Vorlage: [`skill/cursor/SKILL.md`](skill/cursor/SKILL.md)).

## Projekte einrichten

Die meisten Projekte brauchen nichts. devhub findet das `dev`- oder `start`-Skript
in der `package.json`, auch in Unterordnern wie `web/` oder `app/`, und übergibt den
Port mit `--port` beziehungsweise `PORT`. Eine API unter `server/` wird als zweiter
Prozess erkannt, ebenso Python mit `app.py`, `main.py` oder `server.py` und ein
vorhandenes `.venv`.

Passt die Ableitung nicht, etwa bei Docker Compose oder uvicorn, legst du eine
`devhub.json` ins Projekt:

```json
{
  "profiles": {
    "default": [
      { "name": "web", "role": "frontend", "cmd": ["npm", "run", "dev", "--", "--port", "{port}", "--strictPort"] },
      { "name": "api", "role": "backend", "cwd": "server", "env": { "PORT": "{port}" }, "cmd": ["npm", "run", "dev"] }
    ]
  }
}
```

Ein Profil aus der Datei ersetzt nur das gleichnamige abgeleitete. Trägst du nur
ein Profil `smoke` ein, bleibt `default` abgeleitet. Eine Datei ganz ohne
`profiles` ist erlaubt und ergänzt nur, zum Beispiel `displayName` oder den
Abschnitt `worktree`. Schlüssel, die devhub nicht kennt, meldet `devhub list` als
Hinweis, damit ein Tippfehler auffällt.

Platzhalter in `cmd` und `env`: `{port}`, `{url}`, `{frontendUrl}`,
`{backendUrl}`, `{host}`, `{bindHost}`, `{project}`, `{profile}`, `{path}`.

Next.js kann nicht auf einem festen Port bestehen und weicht still aus, wenn er
belegt ist. devhub merkt das nach dem Start, stoppt den Server wieder und meldet
es, statt einen zweiten Server auf einer fremden Nummer laufen zu lassen.

## Im lokalen Netz

`*.localhost` funktioniert nur auf diesem Rechner. Um ein Projekt vom Handy aus
anzusehen, schaltest du in den Einstellungen unter **Hub & Netzwerk** die
Freigabe ein. Dann

- binden abgeleitete Startkommandos an alle Interfaces (`--host 0.0.0.0`, bei
  Next `--hostname`),
- bekommt jeder Prozess eine zweite Adresse `http://<ip>:<port>`,
- bekommt das Frontend seine API unter derselben IP statt unter `127.0.0.1`.

Die IP wird bei jedem Abruf gemessen, nicht gespeichert. Statt der IP kannst du
einen Namen eintragen, etwa `<rechner>.local`; Vite lässt Namen aber erst durch,
wenn das Projekt sie unter `server.allowedHosts` erlaubt (Next:
`allowedDevOrigins`). Eigene Startkommandos in `devhub.json` binden über
`{bindHost}`. Ob es geklappt hat, zeigen `devhub up` und `devhub doctor`.

Der Hub selbst und alle Worktrees bleiben auf diesem Rechner.

## Was devhub zusichert

- Server laufen in einer eigenen Prozessgruppe und überleben Terminal, Editor und
  Agenten-Sitzung. Gestoppt wird immer die ganze Gruppe.
- Ob etwas läuft, entscheidet eine Verbindung auf den Port, nicht eine PID-Datei.
- Eine vermerkte Gruppe wird nur beendet, wenn Startzeit oder Port belegen, dass
  sie noch devhub gehört. Nach einem Neustart des Rechners kann dieselbe PID eine
  ganz andere Shell sein.
- Ist der Port vor dem Start belegt, startet devhub nichts und nennt den Prozess,
  der ihn hält.
- Der Hub lauscht nur auf `127.0.0.1`. Schreibende Anfragen aus dem Browser nimmt
  er nur von seiner eigenen Oberfläche an, nicht von Dev-Servern unter
  `*.localhost`.

## Dateien auf dem Rechner

| Was | Wo |
| --- | --- |
| Registry: Slots, Worktrees, Anzeigenamen, Einstellungen | `~/.config/devhub/registry.json` |
| Laufzustand | `~/.local/state/devhub/state.json` |
| Logs | `~/.local/state/devhub/logs/` |
| launchd | `~/Library/LaunchAgents/dev.local.devhub.plist` |
| Claude-Code-Mod | `env.CLAUDE_CODE_PLUGIN_DIRS` in `~/.claude/settings.json` |

Einstellungen in der Registry, die meisten auch in der Oberfläche:

| Schlüssel | Bedeutung | Standard |
| --- | --- | --- |
| `roots` | Projekt-Wurzeln | `~/Dev` |
| `hubPort` | Port der Oberfläche | `4000` |
| `domainSuffix` | Endung der Adressen | `localhost` |
| `networkAccess` | Dev-Server im lokalen Netz | `false` |
| `networkHost` | Name statt gemessener IP | leer |
| `editor` | Befehl für „Im Editor öffnen“ | `cursor` |
| `readyTimeoutMs` | Wie lange ein Start auf den Port wartet | `60000` |
| `showGlobalAgentContext` | Globale Agent-Dateien in der Detailansicht | `true` |

## Wenn etwas nicht klappt

**Der Hub antwortet nicht.** `devhub service status` zeigt, ob launchd ihn kennt,
`devhub service install` lädt ihn neu, `devhub doctor` sucht nach Ursachen.

**Ein Server wird nicht bereit.** `devhub logs <projekt>` zeigt die letzten Zeilen.
Häufig fehlen Abhängigkeiten, oder das Startskript ignoriert `--port`. Dann hilft
eine `devhub.json` mit festem Kommando.

**„Port ist belegt von …“** Ein Server läuft, den devhub nicht gestartet hat. Den
Prozess beenden (die Meldung nennt die PID) und erneut `devhub up`.

**Projekt erscheint nicht.** Es liegt in keiner Wurzel, oder devhub erkennt kein
Startkommando. `devhub list` nennt den Grund. Sammelordner mit mehreren
Unterprojekten nimmst du einzeln auf: `devhub adopt sammlung/app`.

**`npm link` scheitert ohne Admin-Rechte.** Dann `node ~/Dev/devhub/bin/dev.js …`
oder ein Shell-Alias.

**Linux, Windows?** Noch nicht. Der Dauerbetrieb hängt an launchd.

## Entfernen

```bash
devhub down --alle
devhub service uninstall
npm unlink -g devhub
```

Danach bei Bedarf:

- `rm -rf ~/.config/devhub ~/.local/state/devhub` für Registry, Zustand und Logs,
- `rm -rf ~/.cursor/skills/devhub` für den Cursor-Skill,
- den devhub-Abschnitt aus `~/.claude/CLAUDE.md`, `~/.cursor/rules/devhub.mdc` und
  `~/.codex/AGENTS.md` löschen,
- `devhub sync --global --ohne-mod` vorher ausführen, um den Mod aus den
  Claude-Code-Einstellungen zu nehmen,
- pro Projekt `devhub forget <ordner>`, um die lokalen Agent-Dateien zu entfernen.

Ohne `service uninstall` versucht launchd den Hub weiter zu starten, auch wenn der
Ordner schon gelöscht ist.

## Am Hub entwickeln

```bash
npm test                              # Kern, Worktrees, Sicherheit
claude plugin test claude-mod         # Mod, gegen eine nachgestellte Hub-API
npm run serve:dev                     # zweite Oberfläche auf Port 4001
```

Die Tests legen Registry und Zustand in temporäre Ordner und fassen weder deine
Registry noch deine Projekte an. Die Instanz auf 4000 bitte nicht zum Ausprobieren
benutzen: sie verwaltet die echten Server. Hinweise für Agenten in diesem Repo
stehen in [AGENTS.md](AGENTS.md), Farben und Typografie der Oberfläche in
[DESIGN.md](DESIGN.md).

Beiträge sind willkommen. Bedingungen: Tests grün, keine Laufzeit-Abhängigkeiten,
Texte für Menschen auf Deutsch, Bezeichner im Code auf Englisch.

## Lizenz

[MIT](LICENSE)

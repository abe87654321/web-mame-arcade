import type { Dictionary, GameNames } from "./types";

/**
 * Deutsch. Key set is the English base's; a missing key is a compile error.
 */
export const de: Dictionary = {
  // App shell + status (app.ts, main.ts)
  "app.title": "Web MAME Arcade",
  "topbar.signOut": "Abmelden",
  "status.loading": "Wird geladen...",
  "status.loadingGame": "{title} wird geladen...",
  "status.watching": "schaut {title} zu",
  "status.connectingRoom": "verbinde mit dem Raum...",
  "status.loadingReplay": "Replay von {title} wird geladen...",
  "status.replaying": "Replay von {title} läuft",
  "status.failedLoad": "{title} konnte nicht geladen werden: {error}",
  "status.signInToEnter": "Melde dich an, um diesem Raum beizutreten.",
  "status.waitingPlayers": "warte auf Spieler...",
  "status.onlyHostCanStart": "nur der Host kann das Spiel starten",
  "notFound.noSuchPage": "Keine solche Seite: {path}",
  "notFound.unknownGame": "Unbekanntes Spiel: {driver}",
  "match.connecting": "verbinde mit dem Raum...",
  "match.waitingForPeers": "warte auf Spieler...",
  "match.waiting": "synchronisiere...",
  "match.running": "online im Spiel",
  "match.paused": "pausiert",
  "match.started": "diese Partie hat schon begonnen, du kannst aber zusehen",
  "controls.panel": "Steuerung",
  "controls.leave": "Spiel verlassen",

  // Sign in (arcade-view buildSignIn)
  "signin.createAccount": "Konto erstellen",
  "signin.signIn": "Anmelden",
  "signin.note": "Du brauchst ein Konto, um online zu spielen, zuzuschauen und deine Punkte zu behalten.",
  "signin.playerName": "Spielername",
  "signin.password": "Passwort",
  "signin.passwordLong": "Passwort, mindestens 8 Zeichen",
  "signin.createButton": "Konto erstellen",
  "signin.signInButton": "Anmelden",
  "signin.switchRegister": "Ich habe schon ein Konto",
  "signin.switchSignin": "Konto erstellen",

  // Games + rooms (arcade-view buildGames / buildAllRooms / roomRow)
  "games.heading": "Spiele",
  "games.genreDefault": "Arcade",
  "games.roomOpen": "{count} Raum offen",
  "games.roomsOpen": "{count} Räume offen",
  "rooms.heading": "Offene Räume",
  "rooms.relayDown":
    "Der Spielserver antwortet nicht, daher ist Online-Play aus. Starte das Relay und warte einen Moment.",
  "rooms.loading": "Suche nach Räumen…",
  "rooms.none": "Keine offenen Räume. Wähle ein Spiel, um einen zu eröffnen.",
  "rooms.join": "Beitreten",
  "rooms.watch": "Zuschauen",
  "rooms.playingNow": "Jetzt im Spiel",
  "rooms.streamPlay": "Stream-Play",
  "rooms.waiting": "Wartet auf Start",
  "rooms.noFreeSeat": "Kein freier Platz",
  "rooms.watcher": "{count} Zuschauer",
  "rooms.watchers": "{count} Zuschauer",
  "rooms.mine": "Du bist in einem anderen Fenster in diesem Raum",

  // Per-game lobby (arcade-view buildGameLobby)
  "gameLobby.allGames": "Alle Spiele",
  "gameLobby.upToPlayers": "bis zu {count} Spieler",
  "gameLobby.onePlayer": "1 Spieler",
  "gameLobby.rolePlayer": "Spieler",
  "gameLobby.roleWatcher": "Zuschauer",
  "gameLobby.signInToSee": "Melde dich an, um zu sehen, wer spielt.",
  "gameLobby.playOnline": "Online spielen",
  "gameLobby.playOnlineDesc":
    "Eröffne einen Raum. Er erscheint in diesem Lobby, damit andere beitreten oder zuschauen können.",
  "gameLobby.openRoom": "Raum eröffnen",
  "gameLobby.playAlone": "Allein spielen",
  "gameLobby.playAloneSignedIn": "Dein Bestwert wird gespeichert.",
  "gameLobby.playAloneGuest": "Funktioniert ohne Konto. Punkte werden nicht gespeichert.",
  "gameLobby.streamPlay": "Stream-Play",
  "gameLobby.streamPlayDesc":
    "Das Spiel läuft nur auf deinem Computer. Die anderen sehen dein Bild.",
  "gameLobby.openStream": "Stream eröffnen",
  "gameLobby.roomsNone": "Gerade ist kein Raum offen.",
  "gameLobby.watchHeading": "Räume, denen du zuschauen kannst",
  "gameLobby.noOnline": "Dieses Spiel hat keine Online-Partien, daher gibt es nichts zu sehen.",
  "gameLobby.watchNone":
    "Gerade spielt niemand. Sobald jemand einen Raum eröffnet, erscheint er hier.",

  // Scores (arcade-view buildMyScores / buildBestScores / buildBoard / dayText)
  "myScores.heading": "Deine Punkte",
  "myScores.unreachable": "Der Punkteserver antwortet nicht.",
  "myScores.empty": "Spiele, die du spielst, erscheinen hier mit deinem Bestwert.",
  "myScores.playedOnce": "{count}× gespielt, zuletzt {day}",
  "myScores.playedTimes": "{count}× gespielt, zuletzt {day}",
  "myScores.noScore": "Punkte noch nicht lesbar",
  "myScores.rank": "Platz {rank}",
  "best.heading": "Bestwerte",
  "best.unreachable": "Der Punkteserver antwortet nicht.",
  "best.none": "Noch kein Wert",
  "best.note": "So, wie die Spielerbrowser sie gemeldet haben. Nicht verifiziert.",
  "board.heading": "Punkteliste",
  "board.unreachable": "Der Punkteserver antwortet nicht.",
  "board.unreadable": "Die Punkte dieses Spiels sind noch nicht lesbar.",
  "board.none": "Noch keine Punkte.",
  "board.note": "Bestwert jedes Spielers, so wie sein Browser ihn gemeldet hat. Nicht verifiziert.",
  "date.today": "heute",
  "date.yesterday": "gestern",

  // Sign-in errors (arcade-page)
  "error.invalidLogin": "Dieser Name und dieses Passwort passen nicht zusammen.",
  "error.invalidCredentials": "Gib einen Namen und ein Passwort mit mindestens 8 Zeichen ein.",
  "error.nameTaken":
    "Diesen Namen benutzt schon jemand. Wähle einen anderen oder melde dich an.",
  "error.unreachable":
    "Der Account-Server antwortet nicht. Starte die API und versuche es noch einmal.",
  "error.signInAgain": "Bitte melde dich erneut an.",

  // In-game lobby overlay (lobby-view)
  "lobby.connecting": "Verbinde",
  "lobby.everyoneReady": "Alle sind bereit",
  "lobby.waitingPlayers": "Warte auf Spieler",
  "lobby.playing": "Im Spiel",
  "lobby.inProgress": "Partie läuft",
  "lobby.ended": "Partie beendet",
  "lobby.disconnected": "Getrennt",
  "lobby.ready": "Bereit",
  "lobby.notReady": "Nicht bereit",
  "lobby.connectingSeat": "Verbinde",
  "lobby.host": "Host",
  "lobby.you": "Du",
  "lobby.openSeat": "Freier Platz",
  "lobby.startGame": "Spiel starten",
  "lobby.cancelReady": "Bereitschaft aufheben",
  "lobby.imReady": "Ich bin bereit",
  "lobby.stopVideo": "Video stoppen",
  "lobby.shareVideo": "Video teilen",
  "lobby.watchInstead": "Stattdessen zuschauen",
  "lobby.leaveRoom": "Raum verlassen",
  "lobby.close": "Schließen",
  "lobby.outOfSync": "Außer Sync",
  "lobby.paused": "Pausiert",
  "lobby.hostStarts": "Der Host startet das Spiel.",
  "lobby.waitingForOthers": "Du kannst starten, sobald alle anderen Spieler bereit sind.",
  "lobby.startedWithoutYou":
    "Diese Partie hat ohne dich begonnen. Du kannst ihr zuschauen oder gehen und einen neuen Raum eröffnen.",
  "lobby.syncLost":
    "Die Spieler sehen nicht mehr dasselbe Spiel und es konnte nicht repariert werden. Verlasse den Raum und eröffne einen neuen. Falls es erneut passiert, steht im Server-Log warum.",
  "lobby.videoUnavailable":
    "Video-Teilen braucht einen LiveKit-Server, den dieses Relay nicht hat. Freunde können das Spiel trotzdem mit „Stattdessen zuschauen“ verfolgen.",
  "lobby.videoFailed": "Keine Verbindung zum Video-Server. Das Spiel selbst ist nicht betroffen.",

  // Live scoreboard (scoreboard-view)
  "scoreboard.title": "Punkte",
  "scoreboard.none": "noch keine Punkte",

  // Viewer overlay (viewer-view)
  "viewer.live": "Live",
  "viewer.connecting": "verbinde",
  "viewer.buffering": "puffere",
  "viewer.liveStatus": "live",
  "viewer.ended": "Partie beendet",
  "viewer.reconnecting": "verbinde neu",
  "viewer.video": "Video",
  "viewer.players": "Spieler",
  "viewer.waitingPlayers": "warte auf Spieler",
  "viewer.leave": "Verlassen",

  // Stream-play overlay (stream-view)
  "stream.title": "Stream-Play",
  "stream.connecting": "verbinde",
  "stream.waitingGuests": "bin Host · teile den Link zu dieser Seite",
  "stream.waitingHost": "warte auf das Video des Hosts",
  "stream.hosting": "bin Host",
  "stream.watching": "zuschauend",
  "stream.streaming": "streame",
  "stream.disconnected": "getrennt",
  "stream.ping": "ping {rtt} · Video {video}",
  "stream.host": "Host",
  "stream.you": "du",
  "stream.full": "Alle Plätze sind besetzt, daher schaust du zu.",
  "stream.watchingHint": "Du schaust zu. Deine Tasten haben hier keine Wirkung.",
  "stream.hostHint": "Halte diesen Tab sichtbar: Das Spiel läuft hier für alle.",
  "stream.picture": "Bild: {mode}",
  "stream.picturePyrowave": "PyroWave",
  "stream.pictureVideo": "Video",
  "stream.leave": "Verlassen",

  // Replay overlay (replay-view)
  "replay.title": "Replay · {driver}",
  "replay.loading": "Replay wird geladen...",
  "replay.playing": "läuft",
  "replay.paused": "pausiert",
  "replay.ended": "Partie beendet",
  "replay.error": "Fehler",
  "replay.players": "Spieler",
  "replay.noPlayers": "keine Spieler aufgezeichnet",
  "replay.failedLoad": "Replay konnte nicht geladen werden",
  "replay.resume": "Weiter",
  "replay.pause": "Pause",
  "replay.restart": "Neu starten",
  "replay.leave": "Verlassen",

  // Netplay dev overlay (netplay-overlay) — localized lightly; metric labels stay English.
  "netplay.title": "netplay",
  "netplay.noPeers": "keine Peers",

  // Touch / Config menu (touch-view)
  "touch.config": "Einstellungen",
  "touch.close": "Schließen",
  "touch.coin": "Münze",
  "touch.start": "Start",
  "touch.enemySpeed": "Gegner-Tempo",
  "touch.sensitivity": "Finger-Empfindlichkeit",
  "touch.topSpeed": "Höchstgeschwindigkeit des Schiffes",
  "touch.autoContinue": "Auto-Continue",
  "touch.credits": "Guthaben: {count}",
  "touch.starting": "Starte…",
  "touch.continuing": "Setze fort…",
  "touch.asked": "Öffne Einstellungen und drücke Start, um ein Leben deines Partners zu nehmen",
  "touch.openCoin": "Öffne Einstellungen und drücke Münze",
  "touch.openCoinTwice": "Öffne Einstellungen und drücke zweimal Münze",
  "touch.openStart": "Öffne Einstellungen und drücke Start",
  "touch.autoFireOn": "Auto-Feuern an",
  "touch.autoFireOff": "Auto-Feuern aus",
  "touch.autoAttackOn": "Auto-Angriff an",
  "touch.autoAttackOff": "Auto-Angriff aus",
  "touch.dragRun": "Ziehen und halten zum Laufen",
  "touch.dragDrive": "Ziehen und halten zum Fahren",
  // Base fragments carry no trailing period: the sentence's final `.` is
  // appended by the view, so the aim clause never doubles it.
  "touch.aim": " und zielen",
  "touch.dragOrTapMove": "Ziehen oder tippen zum Bewegen",
  "touch.dragMove": "Ziehen zum Bewegen",
  "touch.secondFinger": " Drücke mit dem zweiten Finger {second}.",
  "touch.slideAim": " Wische ihn, um in eine andere Richtung zu zielen.",
  "touch.doubleTapFire": " Doppel tippen schaltet Auto-{fire} um.",
  "touch.tapAttack": " Wenn sie aus sind, tippe für einen einzelnen Angriff.",
  "touch.wordFire": "Feuern",
  "touch.wordAttack": "Angriff",

  // Language switcher (arcade-view buildTopbar)
  "lang.label": "Sprache",
};

// No per-game names in German (arcade titles stay English).
export const deGames: GameNames = {};

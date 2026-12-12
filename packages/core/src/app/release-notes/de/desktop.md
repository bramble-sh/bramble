---
version: 0.26.0
---

Bramble hat ein neues Design, und jede Bramble-App kann jetzt mit einem Sicherheitsschlüssel entsperrt werden.

- Bramble hat ein neues Design mit neuen Farben, neuer Schrift und großzügigeren Bildschirmen. Um das alte Design zu behalten, wählen Sie unter „Farben“ in „Einstellungen → Darstellung“ die Option „Legacy“.
- Mit einem Sicherheitsschlüssel wie einem YubiKey entsperren Sie in jeder Bramble-App: in den Browser-Erweiterungen, in der Desktop-App, auf dem iPhone (iOS 26.4 oder neuer) und auf Android.
- Wenn „Beim Sperren des Bildschirms sperren“ aktiviert ist, sperrt Bramble auch, wenn Ihr Computer in den Ruhezustand wechselt oder wenn zu einem anderen Benutzer gewechselt wird.
- Fügen Sie einen Computer hinzu, indem Sie den 16-stelligen Code eingeben, der unter dem QR-Code angezeigt wird.
- Kopplung und Synchronisierung sind gegen zukünftige Quantencomputer geschützt: ML-KEM-768 versiegelt den vollständigen Kopplungscode, und die Synchronisierung zwischen Geräten mit dieser Version läuft über Noise KKpsk2 mit einem Schlüssel aus dem Gruppenschlüssel Ihres Tresors.
- Beim Exportieren Ihres Tresors, beim Senden von Einträgen oder beim Hinzufügen einer neuen Entsperrmethode wird jetzt zuerst Ihr Master-Passwort verlangt.
- Aus dem AppImage geöffnete Links lassen Ihren Browser nicht mehr abstürzen, und das Tray-Symbol startet in der richtigen Farbe.
- Bramble sucht einmal täglich nach Updates, während es läuft, nicht nur beim Öffnen.
- Sicherheitskorrekturen in der gesamten App – etwa wird der Tresorschlüssel nicht auf den App-Bildschirmen angezeigt und beim Sperren aus dem Speicher entfernt.

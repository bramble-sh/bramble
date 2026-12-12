---
version: 0.39.0
---

Bramble hat ein neues Design, und jede Bramble-App kann jetzt mit einem Sicherheitsschlüssel entsperrt werden.

- Bramble hat ein neues Design mit neuen Farben, neuer Schrift und großzügigeren Bildschirmen. Um das alte Design zu behalten, wählen Sie unter „Farben“ in „Einstellungen → Darstellung“ die Option „Legacy“.
- Mit einem Sicherheitsschlüssel wie einem YubiKey entsperren Sie in jeder Bramble-App: in den Browser-Erweiterungen, in der Desktop-App, auf dem iPhone (iOS 26.4 oder neuer) und auf Android.
- Kopplung und Synchronisierung sind gegen zukünftige Quantencomputer geschützt: ML-KEM-768 versiegelt den vollständigen Kopplungscode, und die Synchronisierung zwischen Geräten mit dieser Version läuft über Noise KKpsk2 mit einem Schlüssel aus dem Gruppenschlüssel Ihres Tresors.
- Beim Exportieren Ihres Tresors, beim Senden von Einträgen oder beim Hinzufügen einer neuen Entsperrmethode wird jetzt zuerst Ihr Master-Passwort verlangt.
- Nach fünf falschen Master-Passwörtern lässt Bramble Sie warten, bevor Sie es erneut versuchen können.
- Bramble sucht einmal täglich nach Updates, nicht nur beim Öffnen.
- Sicherheitskorrekturen in der gesamten App – etwa wird der Tresorschlüssel nicht auf den App-Bildschirmen angezeigt und beim Sperren aus dem Speicher entfernt.

---
version: 0.26.0
---

Bramble ha un nuovo aspetto e tutte le app Bramble ora possono essere sbloccate con una chiave di sicurezza.

- Bramble ha un nuovo aspetto, con nuovi colori, un nuovo carattere e schermate più ampie. Per mantenere quello precedente, scelga Legacy alla voce Colori in Impostazioni → Aspetto.
- Sbloccare con una chiave di sicurezza, come una YubiKey, in ogni app Bramble: le estensioni per browser, l'app desktop, iPhone (iOS 26.4 o versioni successive) e Android.
- Con l'opzione “Blocca quando lo schermo si blocca” attiva, Bramble si blocca anche quando il computer entra in sospensione o si passa a un altro utente.
- Aggiungere un computer digitando il codice di 16 cifre mostrato sotto il codice QR.
- L'abbinamento e la sincronizzazione sono protetti contro i futuri computer quantistici: ML-KEM-768 sigilla l'intero codice di abbinamento e la sincronizzazione tra i dispositivi con questa versione usa Noise KKpsk2 con una chiave derivata dalla chiave di gruppo della cassaforte.
- Esportare la cassaforte, inviare elementi o aggiungere un nuovo metodo di sblocco ora richiede prima la password principale.
- I link aperti dall'AppImage non causano più il crash del browser e l'icona nell'area di notifica viene caricata nel colore corretto.
- Bramble controlla la disponibilità di aggiornamenti una volta al giorno durante l'esecuzione, non solo all'apertura.
- Correzioni di sicurezza in tutta l'app, come mantenere la chiave della cassaforte lontana dalle schermate dell'app e cancellarla dalla memoria quando viene bloccata.

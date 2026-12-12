---
version: 1.48.0
---

Bramble a un nouveau look, et toutes les applications Bramble peuvent désormais se déverrouiller avec une clé de sécurité.

- Bramble a un nouveau look, avec de nouvelles couleurs, une nouvelle typographie et des écrans plus spacieux. Pour conserver l’ancienne apparence, choisissez Legacy sous Couleurs dans Paramètres → Apparence.
- Le menu de remplissage automatique ainsi que les cartes d’enregistrement et de clé d’accès sur les pages web ont également le nouveau look.
- Déverrouiller avec une clé de sécurité, comme une YubiKey, dans chaque application Bramble : les extensions de navigateur, l’application de bureau, sur iPhone (iOS 26.4 ou ultérieur) et Android.
- Ajouter un ordinateur en saisissant le code à 16 chiffres affiché sous le code QR.
- L’appairage et la synchronisation sont protégés contre les futurs ordinateurs quantiques : ML-KEM-768 scelle le code d’appairage complet, et la synchronisation entre les appareils utilisant cette version utilise Noise KKpsk2 avec une clé issue de la clé de groupe de votre coffre-fort.
- Exporter votre coffre-fort, envoyer des éléments ou ajouter un nouveau moyen de déverrouillage nécessite désormais la saisie préalable de votre mot de passe principal.
- La carte d’enregistrement propose uniquement de mettre à jour un identifiant pour le même compte, au lieu de lister tous les identifiants sur un site encombré.
- Correctifs de sécurité dans toute l’application, notamment pour garder la clé du coffre-fort hors des écrans de l’application et l’effacer de la mémoire lorsque vous verrouillez.

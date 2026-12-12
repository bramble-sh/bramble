---
version: 0.39.0
---

O Bramble tem uma nova aparência, e todos os aplicativos do Bramble agora podem ser desbloqueados com uma chave de segurança.

- O Bramble tem uma nova aparência, com novas cores, tipografia e telas mais espaçosas. Para manter a antiga, escolha Legado em Cores, em Configurações → Aparência.
- Desbloquear com uma chave de segurança, como uma YubiKey, em todos os aplicativos do Bramble: nas extensões de navegador, no aplicativo para desktop, no iPhone (iOS 26.4 ou posterior) e no Android.
- O emparelhamento e a sincronização estão protegidos contra futuros computadores quânticos: o ML-KEM-768 sela o código de emparelhamento completo, e a sincronização entre dispositivos nesta versão usa Noise KKpsk2 com uma chave derivada da chave de grupo do seu cofre.
- Exportar o seu cofre, enviar itens ou adicionar uma nova forma de desbloqueio agora solicita a sua senha mestra primeiro.
- Após cinco senhas mestras incorretas, o Bramble faz você aguardar antes de tentar novamente.
- O Bramble verifica se há atualizações uma vez por dia, não apenas ao abrir.
- Correções de segurança em todo o aplicativo, como manter a chave do cofre longe das telas do aplicativo e removê-la da memória ao bloquear.

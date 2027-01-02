---
version: 0.4.0
---

La hora de la última sincronización es correcta cuando usa el buzón.

- La hora de la última sincronización ahora tiene en cuenta el buzón, no solo las sincronizaciones directas entre dispositivos.
- Desactivar el buzón y volver a activarlo ya no omite los cambios realizados en ese intervalo.
- Se corrigió un caso en el que, al eliminar un dispositivo, el cambio no llegaba a sus otros dispositivos.
- El buzón ya no se queda atascado al pasarlo de su propio servidor al de Bramble.
- Se corrigió un caso en el que un dispositivo tardaba hasta una hora en recibir los cambios después de mover su buzón a otro servidor.
- bramble config password-echo establece lo que ve mientras escribe una contraseña, o no muestra nada en absoluto.

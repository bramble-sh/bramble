---
version: 1.48.0
---

Bramble tiene un nuevo aspecto y todas las aplicaciones de Bramble ahora pueden desbloquearse con una llave de seguridad.

- Bramble tiene un nuevo aspecto, con nuevos colores, una nueva tipografía y pantallas más amplias. Para conservar el anterior, elija Legacy en Colores, dentro de Ajustes → Apariencia.
- El menú de autocompletado y las tarjetas de guardar y de passkey en las páginas web también tienen el nuevo aspecto.
- Desbloquear con una llave de seguridad, como una YubiKey, en todas las aplicaciones de Bramble: las extensiones del navegador, la aplicación de escritorio, iPhone (iOS 26.4 o posterior) y Android.
- Añadir un equipo escribiendo el código de 16 dígitos que aparece debajo del código QR.
- El emparejamiento y la sincronización están protegidos contra futuros ordenadores cuánticos: ML-KEM-768 sella el código de emparejamiento completo y la sincronización entre dispositivos en esta versión utiliza Noise KKpsk2 con una clave de la clave de grupo de su caja fuerte.
- Para exportar su caja fuerte, enviar elementos o añadir una nueva forma de desbloqueo, ahora se solicita primero su contraseña maestra.
- La tarjeta de guardar solo ofrece actualizar un inicio de sesión de la misma cuenta, en lugar de enumerar todos los inicios de sesión en un sitio con muchos de ellos.
- Correcciones de seguridad en toda la aplicación, como mantener la clave de la caja fuerte lejos de las pantallas de la aplicación y eliminarla de la memoria al bloquear.

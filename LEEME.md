# Orpheus 2.1 · todo en línea, solo Backblaze

Todo el proyecto vive en esta única carpeta. Se sube completa a GitHub y se edita desde ahí.

```
Orpheus/
├── index.html          La página
├── css/style.css       Estilos
├── js/app.js           Toda la lógica
├── assets/             Logo
├── worker/worker.js    Código del Worker de Cloudflare (se pega en Cloudflare, no se ejecuta en GitHub)
├── herramientas/       Herramienta de uso único para copiar tu biblioteca de Supabase (bórrala al terminar)
└── LEEME.md            Esta guía
```

## Instalación (en este orden)

1. **Cloudflare:** abre tu Worker → *Edit code* → pega todo `worker/worker.js` → *Deploy*. La contraseña de acceso ya está en el código del Worker (`088808`), no hace falta configurar `APP_PASSWORD`. En *Settings → Variables and Secrets* deben existir los Secrets `B2_KEY_ID`, `B2_APP_KEY` y `SIGN_SECRET` (y `ALLOWED_USER_ID` si lo usas). **Si el Worker ya estaba desplegado con una versión anterior, tienes que volver a desplegarlo con este `worker.js`; si no, el login responde «Falta iniciar sesión» y no entra y tampoco se activan las mejoras de caché.**
2. **GitHub:** sube el contenido de esta carpeta al repositorio (arrastra `index.html`, `css`, `js`, `assets`, `worker` y `herramientas`), reemplazando lo anterior. Borra del repositorio `migrar.html` y `migrar-datos.html` si estaban en la raíz.
3. **Solo si tu biblioteca aún está en Supabase:** abre `https://the-orpheus.github.io/Orpheus/herramientas/migrar-desde-supabase.html` y sigue la pantalla. Al terminar, borra la carpeta `herramientas` del repositorio.
4. Abre la página en una ventana privada, entra con tu contraseña y comprueba que todo está.

## Tus reglas y cómo se cumplen

- **No se guardan canciones en el dispositivo:** sin base de datos local ni copias de la música; las canciones se oyen por streaming (nunca se descarga el archivo entero en el navegador). La sesión solo dura mientras la pestaña esté abierta. Al abrir esta versión se borran solos los restos de versiones anteriores.
- **Portadas en caché:** las carátulas se guardan en la caché del navegador (y en la caché del borde de Cloudflare) para no volver a descargarlas de Backblaze al recargar o volver a entrar; así se gastan muchos menos datos.
- **Solo Backblaze:** canciones, carátulas, biblioteca (un archivo JSON) y ajustes viven en tu bucket. Supabase ya no se usa. Cloudflare sigue como intermediario gratuito (sin él, la clave de Backblaze quedaría a la vista en la página).
- **Rendimiento:** la lista aparece en menos de medio segundo; las carátulas se piden solo cuando se ven y quedan cacheadas; la biblioteca se guarda en la caché de Cloudflare y solo se baja de Backblaze cuando cambia; los enlaces de las siguientes canciones se preparan por adelantado (solo la firma, sin descargar audio).
- **Contraseña única:** guardada en Cloudflare, nunca dentro de la página. Tras 5 intentos fallidos desde una conexión se bloquea 30 minutos.
- **Selección múltiple:** pulsa *Seleccionar* en la cabecera (o usa Ctrl/clic, Shift+clic o Shift+clic para un rango) para marcar varias canciones y marcar/desmarcar favoritos, añadirlas a una lista o crear una nueva, quitarlas de la lista actual, añadirlas a la cola o borrarlas en bloque. `Esc` sale del modo selección.

## Notas

- Para que un dispositivo recuerde la sesión, en `js/app.js` cambia `rememberLogin: false` por `true` (eso sí guarda la sesión en el dispositivo).
- Los cambios se suben a los pocos segundos; si cierras la pestaña con cambios sin subir, el navegador te avisa.
- `worker/worker.js` solo contiene el nombre de tu bucket y su dirección pública, nunca claves ni contraseñas (esas viven en Cloudflare).
- **Etiquetas al añadir archivos:** se leen título, autor, álbum, nº de pista y carátula en MP3 (ID3v2/ID3v1), FLAC, OGG/Opus (Vorbis comments), M4A/MP4 (átomos iTunes) y WAV (`LIST/INFO` y chunk `id3`). En los formatos sin etiquetas se usa el nombre del archivo.
- Si editas `js/app.js` o `css/style.css`, sube también `index.html` con el número `?v=` cambiado (por ejemplo `?v=15`) para que los navegadores descarguen la versión nueva.
- En PC, al abrir el reproductor a pantalla completa, la portada se muestra a la izquierda como un disco que gira mientras suena la música; la cola va a la derecha y los controles siguen abajo.

# Apple Music para Ciacco

Sidecar HTTP comunitario para Ciacco. No es una integración oficial de Apple.
Reemplaza el antiguo plugin de previews por dos caminos de audio completo:
invitado sin cuenta y nativo ALAC/FLAC con una cuenta Apple Music.

## Qué funciona en 0.4.0

- Catálogo público de Apple Music mediante iTunes Search/Lookup y listas RSS
  públicas en `rss.marketingtools.apple.com`: inicio, búsqueda, álbumes,
  artistas y detalle.
- **Modo invitado sin cuenta:** busca una coincidencia estricta por título,
  artista y duración en YouTube Music y la sirve con `Range`/`206` mediante el
  bridge local. La UI muestra el audio como `YouTube Music (coincidencia)`.
- **Modo nativo con cuenta:** el sidecar arranca AMDL v2.6.2 en loopback con
  una base y descargas aisladas. El botón **Conectar cuenta** abre la consola
  web local de AMDL; el usuario inicia sesión con Apple ID y 2FA en el
  navegador. Ciacco detecta la cuenta automáticamente, sin copiar cookies.
- Con una cuenta Apple Music con suscripción activa, AMDL descarga y descifra
  FairPlay en su proceso externo y entrega ALAC/FLAC nativo. El sidecar lo
  cachea dentro de su perfil y lo sirve al motor de Ciacco con `Range`/`206`.
  La UI muestra `Apple Music nativo (FLAC)` o el códec real.
- El primer intento nativo espera un presupuesto corto (10 s por defecto). Si
  la descarga aún no terminó, la reproducción responde por el modo invitado de
  YouTube Music y la descarga nativa sigue en segundo plano. El siguiente
  intento ya usa el archivo nativo cacheado.
- Con la misma cuenta, **Importar** lee la biblioteca de Apple Music desde la
  caché local de AMDL: playlists, la lista **Favoritos** como «Me gusta» y
  artistas seguidos. La primera importación activa `apple_library` y lanza una
  sincronización en segundo plano; no descarga audio.
- Nunca se devuelve `previewUrl` de iTunes como canción completa. Si no hay
  coincidencia invitado segura, se devuelve `not_available`.
- El catálogo instala y verifica cuatro artefactos: `ciacco-apple-music.exe`,
  `amdl.exe`, `ciacco-ytm-bridge.exe` y `yt-dlp.exe`.

## Cuenta y calidad

| Función | Cuenta necesaria | Plan | Audio |
|---|---|---|---|
| Catálogo e inicio | No | — | Metadatos públicos de Apple |
| Reproducción completa invitada | No | — | Coincidencia completa en YouTube Music; no es audio nativo de Apple |
| Reproducción nativa ALAC/FLAC | Sí | Apple Music con suscripción activa | FairPlay descifrado por AMDL; FLAC/ALAC cacheado y servido por Range |
| Importar favoritos, playlists y artistas | Sí | Apple Music con suscripción activa | Sincroniza la biblioteca a la caché local de AMDL; no descarga audio |

`lossless` se declara verdadero porque el modo nativo entrega audio sin pérdida;
el modo invitado informa su `mime`/`bitrate` reales y se etiqueta como audio
alterno. Una coincidencia de YouTube nunca se presenta como ALAC de Apple.

## Configuración

El catálogo funciona sin configuración. `APPLE_STOREFRONT` cambia el país de
iTunes (por defecto `US`).

AMDL se localiza junto al ejecutable del sidecar (`amdl.exe`). Para desarrollo
puede indicarse `CIACCO_AMDL_BIN` o `AMDL_BIN`. El puerto y el directorio de
datos son privados y aleatorios por perfil; no se usan el puerto 18080 ni la
base global de AMDL.

Para un bridge de YouTube Music ya iniciado pueden definirse
`SPOTIFY_YTM_URL` y `SPOTIFY_YTM_TOKEN`, compartidas con el kit. En la
instalación normal no hacen falta.

## Arquitectura

```text
Ciacco -> /v1/* Apple Music sidecar -> iTunes/RSS (catálogo público)
                                    |-> AMDL hijo (login navegador + FairPlay + ALAC/FLAC)
                                    \-> YouTube Music bridge (invitado o fallback inmediato)
```

El sidecar mantiene separadas las credenciales de Apple, el token local de
Ciacco y los secretos efímeros de cada stream. Los archivos nativos solo se
sirven si su ruta real queda dentro del directorio de descargas privado de
AMDL.

## Pruebas

```powershell
npm run check
npm test
bun build src/server.mjs --compile --outfile dist/ciacco-apple-music.exe
```

Las pruebas cubren catálogo, RSS canónico, auth invitado, arranque/consulta de
AMDL, descarga nativa simulada, selección de archivo cacheado, `Range`/`206`,
importación de favoritos/playlists/artistas y rechazo de previews. La descarga
FairPlay real requiere una cuenta Apple Music del usuario.

## Licencia

MIT. El bridge de YouTube Music es un proceso separado bajo
GPL-3.0-or-later. AMDL v2.6.2 es un ejecutable separado bajo AGPL-3.0; su
licencia está en `LICENSE-AMDL` y su código fuente se publica en
<https://github.com/AMDL-Web/apple-music-downloader>. No se copia código AGPL
en este repositorio ni en `ciacco-core`.

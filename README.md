# Apple Music para Ciacco

Sidecar HTTP comunitario para Ciacco. No es una integración oficial de Apple.
Esta versión sustituye el antiguo plugin de previews por reproducción completa
en modo invitado, sin pedir una cuenta.

## Qué funciona en 0.2.2

- Catálogo público de Apple Music mediante iTunes Search/Lookup y listas RSS
  públicas en el host canónico `rss.marketingtools.apple.com`: inicio, búsqueda de canciones, álbumes y artistas, detalle de álbum
  y artista.
- Modo invitado sin cuenta: reproduce la canción completa buscando una
  coincidencia estricta por título, artista y duración en YouTube Music. El
  resultado se devuelve mediante el proxy local `Range`/`206` del bridge y la UI
  lo etiqueta como audio alterno de YouTube Music.
- Se rechazan coincidencias con otra versión o duración. Si no hay una
  coincidencia segura, se devuelve `not_available`; nunca se usa una preview de
  30 segundos de iTunes como canción completa.
- El catálogo de Ciacco instala y verifica tres artefactos: el sidecar de Apple
  Music, `ciacco-ytm-bridge.exe` y `yt-dlp.exe`. El sidecar reutiliza un bridge
  de YouTube Music ya iniciado o arranca una instancia privada en un puerto
  libre.
- El plugin declara `auth` solo para que el host descubra la credencial local
  del sidecar. Su estado es `method: "guest"`: la UI muestra «Modo invitado» y
  no pide una cuenta ficticia.

## Cuenta y calidad

| Función | Cuenta necesaria | Plan | Audio |
|---|---|---|---|
| Catálogo e inicio | No | — | Metadatos públicos de Apple |
| Reproducción completa invitada | No | — | Coincidencia completa en YouTube Music; no es audio nativo de Apple |
| ALAC/FairPlay nativo con AMDL | Sí | Apple Music con suscripción activa | Pendiente de integrar AMDL como motor separado |
| Importar biblioteca de Apple Music | Sí | Apple Music con suscripción activa | Pendiente |

`lossless` queda en `false` en modo invitado. Una coincidencia de YouTube no se
presenta como ALAC de Apple. AMDL (AGPL-3.0) seguirá viviendo como proceso
externo; no se copiará código suyo en `ciacco-core`.

## Configuración

El catálogo funciona sin configuración. `APPLE_STOREFRONT` permite cambiar el
país usado en iTunes; por defecto es `US`.

Para un bridge de YouTube Music ya iniciado pueden definirse
`SPOTIFY_YTM_URL` y `SPOTIFY_YTM_TOKEN`, las mismas variables compartidas por
el kit. En la instalación normal no hacen falta: el sidecar usa el bridge
hermano o lo arranca con la credencial privada generada en memoria.

## Arquitectura

```text
Ciacco -> /v1/* Apple Music sidecar -> iTunes/RSS (catálogo público)
                                    \-> YouTube Music bridge (audio completo invitado)
```

El catálogo, el emparejamiento estricto y el proxy de audio están separados. El
conector no guarda URLs firmadas ni presenta la preview de iTunes como stream.

## Pruebas

```powershell
npm run check
npm test
bun build src/server.mjs --compile --outfile dist/ciacco-apple-music.exe
```

Las pruebas cubren el mapeo del catálogo, los límites de paginación, el rechazo
de identificadores inválidos y que la resolución final nunca devuelve
`previewUrl`. La prueba con una cuenta Apple real y AMDL requiere credenciales
del usuario.

## Licencia

MIT. El bridge de YouTube Music es un proceso separado bajo
GPL-3.0-or-later; AMDL, si se integra, quedará fuera del repositorio MIT.

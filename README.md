# Apple Music previews para Ciacco

Plugin JS de sesión para Ciacco. Usa la API pública de iTunes Search/Lookup y
las listas RSS públicas de Apple. No requiere cuenta, cookies ni sesión.

## Qué hace

- Busca canciones, álbumes y artistas.
- Reproduce la preview pública de 30 segundos de una canción.
- Abre un álbum y lista sus pistas/previews.
- Inicio muestra las canciones y álbumes más escuchados de EE. UU.
- En «Todo», una sola consulta de canciones deriva también álbumes y artistas
  para no hacer tres peticiones secuenciales.

La API pública no entrega URLs completas de Apple Music: las pistas son
previews. La reproducción completa requiere MusicKit, una cuenta y el flujo
FairPlay de Apple; no se simula ni se descifra en este plugin.

## Uso

Instala la carpeta como plugin JS en **Fuentes → Avanzado** y actívala. El
manifiesto la instala apagada y con `sessionOnly: true`: no guarda URLs,
historial ni descargas. `npm test` cubre el mapeo y la validación de URL.

Los dominios permitidos son `itunes.apple.com`, `*.apple.com`,
`*.mzstatic.com` y `rss.applemarketingtools.com`.

## Licencia

MIT. No es una integración oficial de Apple; las previews y metadatos siguen
siendo propiedad de sus titulares.

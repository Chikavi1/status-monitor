# Contribuir

Gracias por ayudar a mejorar Status Monitor.

## Antes de empezar

- Usa Node.js 22.19.0 o posterior.
- Instala dependencias con `npm ci`.
- Ejecuta `npm test` antes de enviar cambios.
- Ejecuta `npm run deploy:check` con una cuenta local configurada antes de cambiar la configuración de Cloudflare.

## Flujo recomendado

1. Crea una rama descriptiva desde `master`.
2. Mantén los cambios pequeños y enfocados.
3. Añade o actualiza pruebas para cambios de comportamiento.
4. Ejecuta las pruebas y registra los resultados.
5. Describe el problema, la solución y el impacto operativo en el Pull Request.

## Convenciones

- JavaScript moderno compatible con el runtime de Workers.
- Sin módulos ni tipos Node dentro de `src/` salvo que estén habilitados explícitamente.
- Mantén los nombres públicos de servicios, estados y claves KV compatibles.
- Usa logs JSON estructurados con nombres de evento claros.
- No incluyas secretos, IDs personales o contenido sensible en fixtures o logs.
- Documenta cambios de API, configuración o limitaciones conocidas.

## Pruebas

```bash
npm test
```

Cuando añadas una prueba, reproduce el comportamiento en `test/status.test.mjs` y usa mocks locales para evitar dependencias externas.

## Configuración

No publiques:

- IDs reales de KV ajenos a tu entorno.
- tokens de Cloudflare.
- variables privadas.
- datos internos obtenidos de endpoints monitoreados.

Usa namespaces de prueba y credenciales locales antes de desplegar.

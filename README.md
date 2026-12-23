# Status Monitor

[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![Tests](https://img.shields.io/badge/tests-node:test-5FA04E?logo=node.js&logoColor=white)](test/status.test.mjs)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Página de estado ligera y de baja latencia para monitorear varios servicios web. Se ejecuta como **Cloudflare Worker**, guarda una instantánea en **Workers KV**, conserva historial y usa **Cache API** para reducir lecturas públicas.

## Características

- Monitoreo periódico con Cron Trigger cada 5 minutos.
- Comprobaciones HTTP concurrentes con timeout individual de 5 segundos.
- Estados explícitos: `operational`, `degraded`, `outage` y `unknown`.
- Página pública adaptable para escritorio y móvil.
- Historial segmentado por intervalos de 8 horas.
- Caché oportunista de 30 segundos y respaldo local de hasta 24 horas.
- Comprobación manual al entrar sin sobrescribir el estado compartido.
- Logs estructurados y observabilidad habilitada.
- Migración compatible con el formato anterior de historial.
- Sin dependencias de aplicación en ejecución; solo Wrangler para desarrollo y despliegue.

## Cómo funciona

```text
Cron Trigger (cada 5 min)
        │
        ▼
Comprobación paralela ──► 4 servicios HTTP
        │
        ▼
¿Estado o historial cambió?
        │ sí
        ▼
Workers KV ── status:latest + status:history
        │
        ▼
Cache API (30 s) ◄── solicitudes públicas
        │
        ▼
/api/status o página HTML
```

1. El Cron Trigger ejecuta las comprobaciones de los servicios configurados en `src/index.js`.
2. Los resultados se comparan con la instantánea anterior. Si cambian el estado, el código HTTP o el error, se guarda una instantánea nueva.
3. El historial toma una muestra horaria y conserva hasta 90 segmentos de 8 horas.
4. `/api/status` sirve primero una entrada local de Cache API; si vence, consulta KV.
5. `/api/status?check=1` realiza una comprobación viva para el visitante. Esta ruta no modifica KV ni el historial compartido.

## Estados

| Estado | Significado |
|---|---|
| `operational` | El servicio respondió con HTTP exitoso (2xx o 3xx). |
| `outage` | El servicio respondió, pero el HTTP no fue exitoso. |
| `unknown` | Timeout, error de conexión o resultado indeterminado. |
| `degraded` | Los servicios tienen estados mixtos o hay incidentes parciales. |

Los errores de red se clasifican como `unknown`: no permiten distinguir una caída del servicio de un problema de red. El campo `lastKnown` conserva el último resultado HTTP válido.

## API

### Estado compartido

```http
GET /api/status
```

Devuelve la instantánea persistida y el historial. La respuesta no se guarda en caché del navegador (`Cache-Control: no-store`).

### Comprobación viva

```http
GET /api/status?check=1
```

Realiza comprobaciones HTTP en el momento de la solicitud. Su resultado es exclusivo de esa respuesta y no reemplaza la instantánea compartida.

Ejemplo abreviado:

```json
{
  "status": "operational",
  "lastUpdated": "2026-12-22T10:00:00.000Z",
  "overallStatus": "operational",
  "summary": {
    "total": 4,
    "operational": 4,
    "down": 0,
    "unknown": 0
  },
  "source": "live-check",
  "services": []
}
```

Los clientes existentes deben conservar la compatibilidad con `status`, `lastUpdated`, `updatedAt`, `overallStatus`, `summary`, `latency`, `checkedAt` e `history`. El campo `services[].status` usa `outage` en la versión actual; `overallStatus` mantiene `down` como alias legado de ese estado.

## Requisitos

- Node.js 22.19.0 o posterior.
- npm.
- Cuenta de Cloudflare con acceso a Workers y Workers KV.
- Wrangler 4.

## Instalación local

```bash
npm ci
npm test
npm run dev
```

La aplicación estará disponible en la URL que indique Wrangler. Para probarla:

```text
http://localhost:8787/
http://localhost:8787/api/status
http://localhost:8787/api/status?check=1
```

## Configuración y despliegue

### 1. Crear o seleccionar KV

Crea un namespace nuevo y reemplaza su ID en `wrangler.toml`:

```bash
npx wrangler kv namespace create STATUS_KV
```

> No publiques ni reutilices namespaces ajenos sin confirmar el propietario y los datos existentes.

### 2. Configurar los monitores

Edita `MONITORS` en `src/index.js`. Cada entrada debe incluir:

- `id`: identificador estable usado en KV e historial.
- `name`: nombre visible.
- `description`: descripción breve.
- `url`: endpoint público de salud compatible con `GET`.

Cambiar la configuración modifica `MONITOR_CONFIG_VERSION`, por lo que la siguiente ejecución guardará una nueva instantánea.

### 3. Validar y desplegar

```bash
npx wrangler login
npm test
npm run deploy:check
npx wrangler deploy
```

Después del despliegue:

1. Verifica `/api/status`.
2. Confirma que el cron aparece en el dashboard.
3. Ejecuta una comprobación manual si el cron aún no ha creado datos.
4. Revisa Logs y Traces en Cloudflare.

## Seguridad

- Los secretos no deben almacenarse en `wrangler.toml`, en el código ni en archivos `.env` versionados.
- El endpoint público puede generar solicitudes salientes; usa Cloudflare WAF, Rate Limiting y reglas de Bot Management si el tráfico es público.
- No agregues endpoints sensibles ni credenciales a la respuesta JSON.
- Mantén los nombres de usuario y metadatos internos fuera de los servicios públicos.
- Los logs están limitados a eventos técnicos y no incluyen cuerpos de respuesta ni credenciales.
- No confíes en caché o datos KV sin validar su estructura; el código comprueba tipos básicos antes de generar la respuesta.
- Usa HTTPS únicamente para los monitores.
- No uses un rate limit exclusivamente como frontera de seguridad si el servicio monitorizado permite tráfico público anónimo.
- Rota el namespace o datos comprometidos siguiendo tu procedimiento de incidentes.

## Buenas prácticas operativas

- Mantén cada endpoint de salud corto y sin efectos secundarios.
- Responde HTTP `200` solo cuando el servicio esté realmente disponible.
- Evita incluir respuestas completas o datos personales en el endpoint de salud.
- No bajes el timeout ni el cron a valores agresivos sin estimar costo y carga.
- Usa más de un monitor externo si necesitas detectar una degradación regional independiente del propio Worker.
- Monitorea los límites diarios de Workers y KV antes de aumentar tráfico o frecuencia.
- Revisa el tiempo de propagación del cron después de cada despliegue.
- Antes de una actualización de compatibilidad, revisa los cambios de runtime y vuelve a ejecutar las pruebas.

## Consistencia y limitaciones

Workers KV es eventualmente consistente: una escritura puede tardar 60 segundos o más en hacerse visible en otras ubicaciones. Cache API también es local por centro de datos y puede evictar entradas antes de su vencimiento.

KV no ofrece compare-and-swap ni transacciones globales. Ejecuciones solapadas, despliegues o lecturas obsoletas pueden perder cambios históricos. Para garantías fuertes de coordinación se necesita Durable Objects.

Una muestra normal puede tener casi una hora de antigüedad. Si no hay datos válidos o la última instantánea tiene más de 75 minutos, los servicios se muestran como `unknown`.

## Estimación de uso

Con el cron actual y sin otros consumidores del mismo namespace:

| Operación | Aproximación diaria |
|---|---:|
| Ejecuciones de cron | 288 |
| Comprobaciones HTTP | 1.152 |
| Lecturas KV del cron | 288 |
| Solicitudes públicas con caché vigente | Sin lectura KV adicional |
| Escrituras por estado estable | 0 o 1 por muestra horaria |

Los límites reales dependen del tráfico, la caché por centro de datos, cambios de estado, compatibilidad de KV y límites de la cuenta. Consulta la documentación oficial de [KV](https://developers.cloudflare.com/kv/platform/pricing/) y [Workers](https://developers.cloudflare.com/workers/platform/limits/).

## Pruebas

```bash
npm test
```

Las pruebas cubren caché, fallos de KV, migraciones, checks concurrentes, timeouts, recuperación, historial y comportamiento de comprobaciones públicas.

## Contribuir

Consulta [CONTRIBUTING.md](CONTRIBUTING.md). Los cambios deben conservar los endpoints, estados y claves KV existentes salvo que se documente una migración compatible.

## Seguridad responsable

Consulta [SECURITY.md](SECURITY.md) para informar vulnerabilidades de forma privada.

## Licencia

Este proyecto está disponible bajo la licencia [MIT](LICENSE).

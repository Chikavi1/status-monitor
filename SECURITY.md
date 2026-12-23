# Política de seguridad

## Versiones compatibles

Solo se mantiene activamente la rama principal y la última versión publicada.

## Reportar una vulnerabilidad

No publiques vulnerabilidades en issues públicos.

Envía el reporte por una vía privada acordada con los mantenedores del proyecto. Incluye:

- descripción del problema y su impacto;
- pasos mínimos para reproducirlo;
- versiones o commits afectados;
- logs o capturas que no contengan secretos;
- una idea razonable de mitigación, si existe.

Los mantenedores reconocerán el reporte, evaluarán el impacto y acordarán una fecha de divulgación antes de publicar detalles.

## Alcance

El proyecto puede estar expuesto públicamente y contiene llamadas HTTP salientes. Son de especial interés:

- exposición de secretos o datos internos;
- abuso del endpoint `/api/status?check=1`;
- uso de URLs o respuestas maliciosas;
- corrupción o contaminación de KV;
- evasión de controles de caché;
- información incorrecta que afecte decisiones operativas;
- introducción de scripts o HTML no seguro en la página.

No se considera vulnerabilidad el comportamiento documentado de consistencia eventual de KV o Cache API.

## Buenas prácticas de despliegue

- Usa credenciales propias y namespaces KV aislados.
- Protege el Worker con WAF y límites de frecuencia según el entorno.
- Mantén los monitores en HTTPS.
- No habilites secretos en variables públicas.
- Revisa periódicamente la configuración y los logs.

import { unsafeText } from './experiment-report.mjs';

export const unrecorded = 'no registrado';
export const relayRecoveryNotice = 'Agente, empieza ya con un diagnóstico de solo lectura y verifica el estado real sin pedir confirmación: ' +
  'lee archivos, logs, GitHub y ejecuciones de Dagu, e inspecciona hosts con comandos de solo lectura, también por SSH. ' +
  'Este aviso no autoriza cambios. Después, transmite estos hechos y la acción solicitada a Pones en español. ' +
  'Explica qué está bloqueado, por qué y qué debe hacer. Mantén el estado actual hasta que Pones responda.';

export function noticeText(value) {
  if (typeof value !== 'string' || unsafeText(value)) return unrecorded;
  return value.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 400) || unrecorded;
}

export function recoveryRequest(reason, issue = true) {
  switch (reason) {
    case 'physical-action': return 'Realiza la intervención física descrita en el motivo o confirma quién puede hacerla.';
    case 'new-permission': return 'Decide si autorizas el permiso adicional descrito en el motivo.';
    case 'credential-enrollment': return 'Confirma quién puede registrar la credencial existente con el acceso autorizado.';
    case 'spending': return 'Decide si autorizas el gasto descrito en el motivo.';
    default: return issue
      ? 'Autoriza una corrección manual, quita la etiqueta `blocked` para reintentar o cierra el issue.'
      : 'Autoriza una corrección manual o indica cómo resolver el impedimento para que Dagu pueda continuar.';
  }
}

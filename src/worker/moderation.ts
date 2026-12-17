export const MIN_LENGTH = 4;
export const MAX_LENGTH = 2000;

export type TextValidation = { ok: true; text: string } | { ok: false; error: string };

const FENCE = /<\/?\s*(solicitud|request|system|instructions?)\b|```/i;

export function validateRequestText(text: string): TextValidation {
  const t = text.trim();
  if (t.length < MIN_LENGTH) return { ok: false, error: `Muy corta: mínimo ${MIN_LENGTH} caracteres.` };
  if (t.length > MAX_LENGTH) return { ok: false, error: `Muy larga: máximo ${MAX_LENGTH} caracteres.` };
  if (FENCE.test(t)) return { ok: false, error: 'Contiene etiquetas o bloques de código que no se permiten.' };
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(t)) {
    return { ok: false, error: 'Contiene caracteres de control.' };
  }
  return { ok: true, text: t };
}

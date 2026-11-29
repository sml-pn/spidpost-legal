import fs from 'node:fs';
import path from 'node:path';
import { db } from './db.js';

let _hist: Record<string, number> | null = null;
function historico(): Record<string, number> {
  if (_hist) return _hist;
  try { _hist = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'data', 'video-prices.json'), 'utf8')); } catch { _hist = {}; }
  return _hist as Record<string, number>;
}

function nomeDe(url: string): string {
  try { return new URL(url).pathname.split('/').pop() || ''; } catch { return String(url).split('?')[0].split('/').pop() || ''; }
}

/** Preco gravado no video: primeiro o registado no render, depois o historico reconstruido. */
export function precoDoVideo(url: string | null | undefined): number | null {
  if (!url) return null;
  const nome = nomeDe(url);
  try {
    const r = db.prepare(`SELECT price_rendered AS p FROM renders WHERE reel_url LIKE ? AND price_rendered IS NOT NULL LIMIT 1`).get('%/' + nome + '%') as any;
    if (r?.p) return Number(r.p);
  } catch { /* coluna ainda nao existe */ }
  const h = historico()[nome];
  return typeof h === 'number' ? h : null;
}

/** Aceita diferenca de ate 2% (para cima ou para baixo). Preco desconhecido = nao confere. */
export function precoConfere(precoVideo: number | null, precoAtual: number | null | undefined, tol = 0.02): boolean {
  if (!precoVideo || !precoAtual) return false;
  return Math.abs(precoAtual - precoVideo) / precoVideo <= tol;
}
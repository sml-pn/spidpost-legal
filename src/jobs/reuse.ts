/**
 * reuse.ts
 * Quando nao ha conteudo novo, reaproveita um video que ja existe no ImageKit.
 * Desligado por padrao: ativar com REUSO_ATIVO=1. Teste sem postar: REUSO_DRY=1.
 */
import 'dotenv/config';
import { db } from '../lib/db.js';
import { publicarReel, publicarStoryVideo } from '../services/instagram.js';
import { gerarRoteiro } from '../services/gemini.js';
import { precoDoVideo, precoConfere } from '../lib/preco.js';

const PASTA = process.env.REUSO_PASTA || '/spidpost';
const utc = (s: string) => Date.parse(String(s).replace(' ', 'T').replace(/Z$/, '') + 'Z');

function cab() {
  return { Authorization: 'Basic ' + Buffer.from((process.env.IMAGEKIT_PRIVATE_KEY || '') + ':').toString('base64'), Accept: 'application/json' };
}

async function listarTudo(): Promise<any[]> {
  const out: any[] = [];
  for (let skip = 0; skip < 10000; skip += 1000) {
    const r = await fetch(`https://api.imagekit.io/v1/files?limit=1000&skip=${skip}`, { headers: cab(), signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error('ImageKit HTTP ' + r.status);
    const pg = (await r.json()) as any[];
    out.push(...pg);
    if (pg.length < 1000) break;
  }
  return out.filter((f) => f.type !== 'folder');
}

function comOrig(url: string): string {
  if (/[?&]tr=/.test(url)) return url;
  return url + (url.includes('?') ? '&' : '?') + 'tr=orig-true';
}

async function acessivel(url: string): Promise<boolean> {
  try {
    const r = await fetch(comOrig(url), { headers: { Range: 'bytes=0-0' }, signal: AbortSignal.timeout(15000) });
    return r.status === 200 || r.status === 206;
  } catch { return false; }
}

async function montarLegenda(p: any, variacao: string): Promise<string> {
  const cta = '\u{1F4AC} Link na bio!';
  try {
    const r: any = await gerarRoteiro({ descricao: null, nome: p.name, preco: p.price, precoOriginal: p.original_price, categoria: p.category, variacao: variacao as any });
    return `${r.legenda}\n\n${cta}\n\n${(r.hashtags || []).join(' ')}`;
  } catch {
    return `${p.name}\n\n${cta}\n\n#achadinhos #mercadolivre`;
  }
}

export async function reaproveitar(slot: string | null): Promise<boolean> {
  const dry = process.env.REUSO_DRY === '1';
  if (!dry && process.env.REUSO_ATIVO !== '1') { console.log('[reuso] desligado (REUSO_ATIVO diferente de 1).'); return false; }
  const minDias = Number(process.env.REUSO_MIN_DIAS || 14);
  const maxIdade = Number(process.env.REUSO_MAX_IDADE_DIAS || 30);
  console.log(`\n[reuso] Sem conteudo novo. A procurar video existente (produto parado >= ${minDias}d, video com ate ${maxIdade}d)...`);

  let todos: any[];
  try { todos = await listarTudo(); }
  catch (e) { console.log('[reuso] nao consegui listar o ImageKit:', (e as Error).message); return false; }
  const reels = todos.filter((f) => String(f.filePath || '').startsWith(PASTA + '/reels/'));
  const stories = todos.filter((f) => String(f.filePath || '').startsWith(PASTA + '/stories/'));
  console.log(`[reuso] ImageKit: ${reels.length} reels e ${stories.length} stories encontrados.`);

  const storyPor = new Map<string, any>();
  for (const s of stories) { const m = /^story-(\d+)-([ABC])_/.exec(s.name || ''); if (m) storyPor.set(m[1] + m[2], s); }

  if (!dry) db.exec(`CREATE TABLE IF NOT EXISTS reuse_log (id INTEGER PRIMARY KEY AUTOINCREMENT, file_name TEXT NOT NULL, product_id INTEGER, ig_media_id TEXT, posted_at TEXT DEFAULT (datetime('now')))`);

  const prods = new Map<number, any>();
  for (const p of db.prepare(`SELECT id, name, price, original_price, category, source, affiliate_url, removed_from_ml, error, status FROM products`).all() as any[]) prods.set(p.id, p);
  const ultimo = new Map<number, number>();
  for (const r of db.prepare(`SELECT product_id, MAX(posted_at) AS m FROM posts_log GROUP BY product_id`).all() as any[]) ultimo.set(r.product_id, utc(r.m));
  const reusado = new Map<string, number>();
  try { for (const r of db.prepare(`SELECT file_name, MAX(posted_at) AS m FROM reuse_log GROUP BY file_name`).all() as any[]) reusado.set(r.file_name, utc(r.m)); } catch { /* tabela ainda nao existe */ }
  const lastCat = (db.prepare(`SELECT category FROM posts_log ORDER BY id DESC LIMIT 1`).get() as any)?.category ?? null;

  const agora = Date.now();
  const _nm = (u: string) => String(u || '').split('?')[0].split('/').pop() || '';
  const frescos = new Set<string>((db.prepare(`SELECT reel_url FROM renders WHERE status = 'READY' AND posted_at IS NULL AND reel_url IS NOT NULL`).all() as any[]).map((r) => _nm(r.reel_url)));
  const cands: any[] = [];
  for (const f of reels) {
    const m = /^reel-(\d+)-([ABC])_/.exec(f.name || '');
    if (!m) continue;
    const p = prods.get(Number(m[1]));
    if (!p) continue;
    if (p.removed_from_ml === 1 || ['REMOVED', 'FAILED'].includes(p.status)) continue;
    if (String(p.error || '').startsWith('produto_invalido') || !String(p.affiliate_url || '').includes('meli.la')) continue;
    if (!((agora - Date.parse(f.createdAt)) / 86400000 <= maxIdade)) continue;
    if (!precoConfere(precoDoVideo(f.url), p.price)) continue;
    if (frescos.has(f.name)) continue;
    const ult = ultimo.get(p.id) ?? 0;
    if (ult && (agora - ult) / 86400000 < minDias) continue;
    cands.push({ f, p, variacao: m[2], story: storyPor.get(m[1] + m[2]) ?? null, ult, reus: reusado.get(f.name) ?? 0 });
  }
  cands.sort((a, b) => (a.p.category === lastCat ? 1 : 0) - (b.p.category === lastCat ? 1 : 0) || a.ult - b.ult || a.reus - b.reus);
  console.log(`[reuso] ${cands.length} candidato(s) elegivel(is).`);

  let falhas = 0;
  for (const c of cands.slice(0, dry ? 5 : 6)) {
    const ok = await acessivel(c.f.url);
    if (dry) {
      console.log(`   - [${c.p.category}] produto ${c.p.id} var ${c.variacao} | ${c.f.name} | criado ${String(c.f.createdAt).slice(0, 10)} | ultimo post ${c.ult ? new Date(c.ult).toISOString().slice(0, 16) : 'nunca'} | story ${c.story ? 'sim' : 'nao'} | acessivel ${ok ? 'sim' : 'NAO'}`);
      continue;
    }
    if (!ok) { console.log('[reuso] video inacessivel, a tentar o proximo:', c.f.name); continue; }
    const caption = await montarLegenda(c.p, c.variacao);
    let reelId: string | null = null;
    try { reelId = await publicarReel({ videoUrl: comOrig(c.f.url), caption }); }
    catch (e) {
      const msg = (e as Error).message;
      console.log('[reuso] erro ao publicar reel:', msg.slice(0, 200));
      if (msg.includes('2207077') || ++falhas >= 2) return false;
      continue;
    }
    if (c.story && precoConfere(precoDoVideo(c.story.url), c.p.price) && (await acessivel(c.story.url))) {
      try { await publicarStoryVideo({ videoUrl: comOrig(c.story.url) }); }
      catch (e) { console.log('[reuso] story falhou:', (e as Error).message.slice(0, 150)); }
    }
    db.prepare(`INSERT INTO posts_log (product_id, turno, source, category, ig_media_id) VALUES (?, 'reuso', ?, ?, ?)`).run(c.p.id, c.p.source, c.p.category, reelId ?? '');
    db.prepare(`INSERT INTO reuse_log (file_name, product_id, ig_media_id) VALUES (?, ?, ?)`).run(c.f.name, c.p.id, reelId ?? '');
    db.prepare(`UPDATE products SET last_posted_at = ?, updated_at = datetime('now') WHERE id = ?`).run(new Date().toISOString(), c.p.id);
    console.log(`[reuso] Reel republicado: ${reelId} (produto ${c.p.id}, ${c.f.name}, slot ${slot ?? '-'})`);
    return true;
  }
  return false;
}
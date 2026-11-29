/**
 * publisher.ts
 * ──────────────────────────────────────────────────────────────────────
 * Estratégia HÍBRIDA com protecções anti-rate-limit:
 *   1. Só publica se passaram >= 30 min desde o último post
 *   2. Só publica se passaram >= 3h desde um erro 2207077 no mesmo produto
 *   3. Comentário com link após publicar o Reel
 * ──────────────────────────────────────────────────────────────────────
 */

import path from 'node:path';
import fs from 'node:fs';
import { db, proximaVariacao, type Variacao } from '../lib/db.js';
import { publicarReel, publicarStoryVideo, publicarFeedImagem, comentarPost } from '../services/instagram.js';
import { slotAtual, getPending, setPending, clearPending, proximoBackoff, ensureScheduleTable, markSlotUsado } from '../lib/schedule.js';
import { uploadImageKit } from '../services/imagekit.js';
import { renovarToken, enviarParaRascunho } from '../services/tiktok.js';
import { reaproveitar } from './reuse.js';
import { precoDoVideo, precoConfere } from '../lib/preco.js';

const MINUTOS_ENTRE_POSTS   = Number(process.env.FORCE_MINUTOS || 40);
const MINUTOS_APERTADO      = Number(process.env.MINUTOS_APERTADO || 60);
const LIMITE_DIARIO_24H     = Number(process.env.LIMITE_DIARIO || 16);
const HORAS_BACKOFF_NIVEIS  = [3, 6, 12, 24];

// [ANTI-VPU] Pede o video original ao ImageKit (nao gasta o limite de transformacoes de video)
function semVpu(url: string): string {
  if (!/ik\.imagekit\.io/.test(url) || !/\.mp4(\?|$)/.test(url) || /[?&]tr=/.test(url)) return url;
  return url + (url.includes('?') ? '&' : '?') + 'tr=orig-true';
}
function montarUrl(caminhoLocal: string): string {
  const base = process.env.PUBLIC_VIDEO_BASE_URL;
  if (!base) throw new Error('PUBLIC_VIDEO_BASE_URL nao definida no .env');
  const fileName = path.basename(caminhoLocal);
  const subDir = fileName.startsWith('story-') ? 'stories' : fileName.startsWith('feed-') ? 'feed' : 'reels';
  return `${base}/${subDir}/${fileName}`;
}

/**
 * Faz upload do ficheiro ao ImageKit e devolve a URL publica.
 * Fallback: se IMAGEKIT_PRIVATE_KEY nao estiver definida, usa montarUrl (Tailscale).
 */
async function uploadPublico(caminhoLocal: string): Promise<string> {
  // Fallback: sem ImageKit configurado, usa URL do Tailscale
  if (!process.env.IMAGEKIT_PRIVATE_KEY) {
    console.log('  [imagekit] Sem chave configurada - a usar Tailscale');
    return montarUrl(caminhoLocal);
  }

  const fileName = caminhoLocal.split(/[\\/]/).pop() || '' ;
  const pasta = fileName.startsWith('story-') ? 'stories'
              : fileName.startsWith('feed-')  ? 'feed'
              : 'reels';

  const url = await uploadImageKit(caminhoLocal, pasta);

  // [FIX] Apagar ficheiro local apos upload bem-sucedido
  try {
    await fs.promises.unlink(caminhoLocal);
    console.log('  [cleanup] ficheiro local apagado: ' + fileName);
  } catch (err) {
    console.log('  [cleanup] aviso: nao consegui apagar ' + fileName + ': ' + (err as Error).message);
  }

  return url;
}

function tipoDoRender(p: string): 'reel' | 'story' | 'feed' | 'unknown' {
  // [FIX] Aceita '/' e '\\' — path.basename do Linux nao corta em '\\'
  const n = p.split(/[\\/]/).pop() ?? p;
  if (n.startsWith('reel-')) return 'reel';
  if (n.startsWith('story-')) return 'story';
  if (n.startsWith('feed-')) return 'feed';
  return 'unknown';
}

function montarLegenda(caption: string, hashtags: string, link?: string): string {
  const cta = '💬 Link na bio!';
  const linkBloco = link ? `\n\n🛒 Link com desconto:\n${link}` : '';
  return `${caption}${linkBloco}\n\n${cta}\n\n${hashtags}`;
}

/**
 * Verifica se podemos publicar agora.
 * Retorna { ok: true } ou { ok: false, motivo, minutosAtePoder }
 */
function contarPosts24h(): number {
  const r = db.prepare(`
    SELECT COUNT(*) as c FROM posts_log
    WHERE date(posted_at, 'localtime') = date('now', 'localtime')
  `).get() as any;
  return r?.c ?? 0;
}

function estaEmModoApertado(): boolean {
  const r = db.prepare(`
    SELECT COUNT(*) as c FROM products
    WHERE error LIKE '%2207077%'
      AND datetime(updated_at) > datetime('now', '-24 hours')
  `).get() as any;
  return (r?.c ?? 0) > 0;
}

function podePublicarAgora(): { ok: boolean; motivo?: string; minutosAte?: number } {
  const posts24h = contarPosts24h();
  if (posts24h >= LIMITE_DIARIO_24H) {
    return {
      ok: false,
      motivo: `Limite diario atingido (${posts24h}/${LIMITE_DIARIO_24H} posts hoje)`,
    };
  }

  const apertado = estaEmModoApertado();
  const minutosExigidos = apertado ? MINUTOS_APERTADO : MINUTOS_ENTRE_POSTS;

  const ultimo = db.prepare(`
    SELECT posted_at FROM renders
    WHERE status = 'POSTED'
    ORDER BY posted_at DESC LIMIT 1
  `).get() as any;

  let _ult: string | null = ultimo?.posted_at ?? null;
  const _pl = db.prepare(`SELECT MAX(datetime(posted_at)) AS p FROM posts_log`).get() as any;
  if (_pl?.p) { const _iso = String(_pl.p).replace(' ', 'T') + 'Z'; if (!_ult || new Date(_iso).getTime() > new Date(_ult).getTime()) _ult = _iso; }
  if (!_ult) return { ok: true };

  const diffMin = (Date.now() - new Date(_ult).getTime()) / 1000 / 60;

  if (diffMin < minutosExigidos) {
    const modo = apertado ? ' [MODO APERTADO]' : '';
    return {
      ok: false,
      motivo: `Ultimo post ha ${Math.round(diffMin)}min (minimo ${minutosExigidos}min${modo})`,
      minutosAte: Math.round(minutosExigidos - diffMin),
    };
  }

  return { ok: true };
}

/**
 * Verifica se o produto esta em backoff (erro recente).
 */
function produtoEmBackoff(productId: number): { emBackoff: boolean; minutosAte?: number } {
  const p = db.prepare(`
    SELECT error, updated_at, COALESCE(attempts, 0) as attempts
    FROM products WHERE id = ?
  `).get(productId) as any;

  if (!p?.error || !p.updated_at) return { emBackoff: false };
  if (!String(p.error).includes('2207077')) return { emBackoff: false };

  const nivelIdx = Math.max(0, Math.min(p.attempts, HORAS_BACKOFF_NIVEIS.length) - 1);
  const horasExigidas = HORAS_BACKOFF_NIVEIS[nivelIdx];

  const diffHoras = (Date.now() - new Date(p.updated_at).getTime()) / 1000 / 60 / 60;

  if (diffHoras < horasExigidas) {
    return {
      emBackoff: true,
      minutosAte: Math.round((horasExigidas - diffHoras) * 60),
    };
  }

  return { emBackoff: false };
}

async function comentarComLink(mediaId: string, produto: any): Promise<void> {
  const link = produto.affiliate_url;
  if (!link) {
    console.log('  [IG] Sem link de afiliado — comentario ignorado');
    return;
  }

  const mensagem = [
    '🛒 Link com desconto:',
    link,
    '',
    'Ou Link na bio que eu envio no teu privado 👇',
  ].join('\n');

  try {
    const commentId = await comentarPost({ mediaId, mensagem });
    console.log(`  [IG] Comentario com link: ${commentId}`);
  } catch (err) {
    console.log('  [IG] Comentario falhou:', (err as Error).message.slice(0, 150));
  }
}

async function publicarStoryComRetry(url: string): Promise<string | null> {
  try {
    return await publicarStoryVideo({ videoUrl: url });
  } catch (err) {
    const msg = (err as Error).message;
    console.log(`  [IG] Story erro: ${msg.slice(0, 150)}`);
    return null;
  }
}

/**
 * [LOCK] Recupera produtos presos em PUBLISHING ha mais de 15 min.
 * Acontece quando um servidor crasha ou fica pendurado a meio.
 */
function recuperarPublishingPresos(): number {
  const r = db.prepare(`
    UPDATE products
    SET status = 'READY', updated_at = datetime('now')
    WHERE status = 'PUBLISHING'
      AND datetime(updated_at) < datetime('now', '-15 minutes')
  `).run();
  if (r.changes > 0) {
    console.log(`  [lock] ${r.changes} produto(s) PUBLISHING presos -> READY`);
  }
  return r.changes;
}

// [FASE 2] Verifica se o vídeo está acessível na nuvem (HEAD, 5s timeout)
async function _urlOk(url: string | null | undefined): Promise<boolean> {
  if (!url) return false;
  try {
    const res = await fetch(semVpu(url), { method: 'HEAD', signal: AbortSignal.timeout(5000) });
    return res.ok;
  } catch { return false; }
}

async function main() {
  console.log('Publisher iniciado...\n');

  // ─── Protecção 1: intervalo minimo entre posts ───
  // [LOCK] Libertar produtos presos em PUBLISHING
  recuperarPublishingPresos();

  // [SLOTS] Verificar se estamos num slot valido ou a retomar um pending
  ensureScheduleTable();
  // [FASE 2] Stale mode — publicar continuamente se o sistema está desatualizado
const _staleH = Number(process.env.STALE_HOURS || 24);
const _lastUpd = db.prepare(`SELECT MAX(last_posted_at) AS u FROM products WHERE last_posted_at IS NOT NULL`).get() as any;
const _diffH = _lastUpd?.u ? (Date.now() - new Date(_lastUpd.u).getTime()) / 3600000 : 999;
const _stale = _diffH > _staleH;
if (_stale) console.log(`  [fase2] Stale: última atualização há ${_diffH.toFixed(1)}h (> ${_staleH}h). Publicação contínua ativada.`);
const slot = _stale ? 'STALE-MODE' : slotAtual();
  const pending = getPending();
  let slotParaPublicar: string | null = null;

  if (slot) {
    // Dentro de um slot — publicar normalmente
    slotParaPublicar = slot;
    if (pending) {
      console.log(`  [slot] ${slot} — limpando pendente anterior`);
      clearPending();
    }
    console.log(`  [slot] Dentro da janela: ${slot}`);
  } else if (pending) {
    // Fora de slot mas ha pending — verificar backoff
    const backoff = proximoBackoff(pending.retry_count);
    const decorrido = (Date.now() - new Date(pending.pending_since).getTime()) / 60000;
    if (decorrido >= backoff) {
      slotParaPublicar = pending.pending_slot;
      console.log(`  [slot] Retomar pendente ${pending.pending_slot} (tentativa ${pending.retry_count + 1}, backoff ${backoff}min)`);
    } else {
      const faltam = Math.round(backoff - decorrido);
      console.log(`  [slot] Fora de janela. Retry em ${faltam} min.`);
      return;
    }
  } else {
    const agora = new Date();
    const hhmm = String(agora.getHours()).padStart(2, "0") + ":" + String(agora.getMinutes()).padStart(2, "0");
    console.log(`  [slot] Fora de janela (${hhmm}). Aguarda proximo slot.`);
    return;
  }

  const check = podePublicarAgora();
  if (!check.ok) {
    console.log('⏸ Bloqueado:', check.motivo);
    console.log('   Proximo publish em ~', check.minutosAte, 'min');
    return;
  }

  // ─── [VARIEDADE] Evitar publicar 2x a mesma categoria seguida ───
  const ultimoPost = db.prepare(`
    SELECT p.category FROM posts_log pl
    INNER JOIN products p ON p.id = pl.product_id
    ORDER BY pl.id DESC LIMIT 1
  `).get() as any;
  const ultimaCategoria = ultimoPost?.category || null;

  // ─── Encontrar produto READY que não esteja em backoff ───
  // [VARIEDADE] Primeiro tenta uma categoria DIFERENTE da ultima
  let candidatos: any[] = [];
  if (ultimaCategoria) {
    candidatos = db.prepare(`
      SELECT DISTINCT p.* FROM products p
      INNER JOIN renders r ON r.product_id = p.id
      WHERE p.removed_from_ml = 0
        AND r.status IN ('READY', 'POSTED') AND r.reel_path NOT LIKE '%feed-%'
        AND (
          p.status IN ('READY', 'PARTIAL')
          OR (p.status = 'COOLDOWN' AND (p.last_posted_at IS NULL OR datetime(p.last_posted_at) < datetime('now', '-12 hours')))
          OR (p.status = 'PENDING' AND p.error IS NULL)
        )
        AND (p.category IS NULL OR p.category != ?)
      ORDER BY 
        CASE p.status WHEN 'READY' THEN 1 WHEN 'PARTIAL' THEN 1 WHEN 'COOLDOWN' THEN 2 WHEN 'PENDING' THEN 3 END,
        p.created_at ASC
      LIMIT 5
    `).all(ultimaCategoria) as any[];
    if (candidatos.length > 0) {
      console.log(`  [variedade] Ultima categoria: "${ultimaCategoria}" — a escolher outra`);
    }
  }

  // Fallback: se nao houver de outra categoria, aceita qualquer um
  if (candidatos.length === 0) {
    if (ultimaCategoria) {
      console.log(`  [variedade] Sem alternativa a "${ultimaCategoria}" — a repetir categoria`);
    }
    candidatos = db.prepare(`
      SELECT DISTINCT p.* FROM products p
      INNER JOIN renders r ON r.product_id = p.id
      WHERE p.removed_from_ml = 0
        AND r.status IN ('READY', 'POSTED') AND r.reel_path NOT LIKE '%feed-%'
        AND (
          p.status IN ('READY', 'PARTIAL')
          OR (p.status = 'COOLDOWN' AND (p.last_posted_at IS NULL OR datetime(p.last_posted_at) < datetime('now', '-12 hours')))
          OR (p.status = 'PENDING' AND p.error IS NULL)
        )
      ORDER BY 
        CASE p.status WHEN 'READY' THEN 1 WHEN 'PARTIAL' THEN 1 WHEN 'COOLDOWN' THEN 2 WHEN 'PENDING' THEN 3 END,
        p.created_at ASC
      LIMIT 5
    `).all() as any[];
  }

  let produto: any = null;
  for (const c of candidatos) {
    const backoff = produtoEmBackoff(c.id);
    if (backoff.emBackoff) {
      console.log(`⏭ Produto ${c.id} em backoff (${backoff.minutosAte}min restantes)`);
      continue;
    }
    // [LOCK] Reclamar produto atomicamente
    const claim = db.prepare(`
      UPDATE products
      SET status = 'PUBLISHING', updated_at = datetime('now')
      WHERE id = ? AND status IN ('READY', 'PARTIAL', 'COOLDOWN', 'PENDING')
    `).run(c.id);

    if (claim.changes === 0) {
      console.log(`  [lock] Produto ${c.id} ja reclamado por outro servidor`);
      continue;
    }

    // [PROTECAO] Verificar se tem link de afiliado valido (meli.la)
    if (!c.affiliate_url || !c.affiliate_url.includes('meli.la')) {
      console.log(`⏭ Produto ${c.id} sem link meli.la — a ignorar`);
      db.prepare(`UPDATE products SET status = 'PENDING', error = 'link_afiliado_invalido' WHERE id = ?`).run(c.id);
      continue;
    }

    // [FASE 2] Verificar se o produto tem pelo menos um render acessível
    const _prodRenders = db.prepare(`SELECT id, reel_url, status FROM renders WHERE product_id = ? AND status IN ('READY', 'POSTED') AND reel_url IS NOT NULL AND reel_path NOT LIKE '%feed-%'`).all(c.id) as any[];
    let _temOk = false;
    for (const _pr of _prodRenders) {
      // Se o render já foi POSTED, confiamos que a URL é válida (o IG já a descarregou)
      if (_pr.status === 'POSTED') {
        _temOk = true; 
        break;
      }
      if (await _urlOk(_pr.reel_url)) { _temOk = true; break; }
      console.log(`  [fase2] Render ${_pr.id} URL inacessível (tentará de novo no próximo ciclo)`);
    }
    if (!_temOk) {
      console.log(`  [fase2] Produto ${c.id} sem renders acessíveis — a passar ao próximo`);
      db.prepare(`UPDATE products SET status = 'READY', updated_at = datetime('now') WHERE id = ?`).run(c.id);
      continue;
    }

        // [PRECO] O preco gravado no video tem de bater com o preco atual do produto
    {
      const _rs = db.prepare(`SELECT id, reel_url FROM renders WHERE product_id = ? AND status IN ('READY', 'POSTED') AND reel_path NOT LIKE '%feed-%' ORDER BY id DESC LIMIT 2`).all(c.id) as any[];
      const _ruim = _rs.filter((x: any) => { const _p = precoDoVideo(x.reel_url); return !!c.price && _p !== null && !precoConfere(_p, c.price); });
      const _desc = _rs.filter((x: any) => !c.price || precoDoVideo(x.reel_url) === null);
      if (_ruim.length === 0 && _desc.length > 0) {
        console.log(`  [preco] Produto ${c.id}: preco do video desconhecido - ignorado sem apagar nada`);
        db.prepare(`UPDATE products SET status = ?, updated_at = datetime('now') WHERE id = ?`).run(c.status, c.id);
        continue;
      }
      if (_ruim.length > 0) {
        console.log(`  [preco] Produto ${c.id}: video com preco diferente do atual (R$ ${c.price}) - descartado, sera renderizado de novo`);
        for (const x of _ruim) db.prepare(`UPDATE renders SET status = 'DELETED' WHERE id = ?`).run(x.id);
        db.prepare(`UPDATE products SET status = 'PENDING', error = NULL, updated_at = datetime('now') WHERE id = ?`).run(c.id);
        continue;
      }
    }
    produto = { ...c, status: 'PUBLISHING' };
    break;
  }

  if (!produto) {
    console.log('Nenhum produto disponivel (todos em backoff ou nenhum READY).');
    try { if (!estaEmModoApertado() && await reaproveitar(slotParaPublicar)) { clearPending(); if (slotParaPublicar) markSlotUsado(slotParaPublicar); } } catch (e) { console.log('[reuso] erro:', (e as Error).message); }
    return;
  }

  const variacao = (produto.next_variation ?? 'A') as Variacao;
  console.log(`Produto: [${produto.category}] ${produto.name.slice(0, 60)}`);
  console.log(`Variacao: ${variacao}`);
  console.log(`Link: ${produto.affiliate_url ?? '(nenhum)'}`);
  console.log('');

  const renders = db.prepare(`
    SELECT * FROM renders WHERE product_id = ? AND status IN ('READY', 'POSTED') AND reel_path NOT LIKE '%feed-%' ORDER BY id DESC LIMIT 2
  `).all(produto.id) as any[];

  const porTipo: Record<string, any> = {};
  for (const r of renders) {
    const t = tipoDoRender(r.reel_path);
    if (t !== 'unknown') porTipo[t] = r;
  }

  console.log('Formatos:', Object.keys(porTipo).join(', '));
  console.log('');

  const primeiro = renders[0];
  // Legenda sem links, sem o aviso de #publi
  const caption = montarLegenda(primeiro.caption, primeiro.hashtags, undefined);

  const publicados: { id: number; mediaId: string }[] = [];
  let reelId: string | null = null;
  let storyId: string | null = null;
  let feedId: string | null = null;
  let erro2207077 = false;
  let erro2207082 = false;

  // ─── Reel ───
  if (porTipo.reel) {
    console.log('[1/3] Publicando Reel...');
    try {
      const url = semVpu(porTipo.reel.reel_url || await uploadPublico(porTipo.reel.reel_path));
      console.log('  URL:', url);
      reelId = await publicarReel({ videoUrl: url, caption });
      publicados.push({ id: porTipo.reel.id, mediaId: reelId! });

      await new Promise((r) => setTimeout(r, 5000));
      console.log('  A postar comentario com link...');
      // [SEGURANÇA] Comentário com link removido para evitar banimento do IG.

      console.log('');
    } catch (err) {
      const msg = (err as Error).message;
      console.error('  ERRO reel:', msg.slice(0, 250), '\n');
      if (msg.includes('2207077')) erro2207077 = true;
    if (msg.includes('IG_RETRY_2207082')) erro2207082 = true;
    }
  }

  // ─── Story ───
  if (porTipo.story && !erro2207077) {
    console.log('[2/3] Publicando Story...');
    const url = semVpu(porTipo.story.reel_url || await uploadPublico(porTipo.story.reel_path));
    console.log('  URL:', url);
    storyId = await publicarStoryComRetry(url);
    if (storyId) publicados.push({ id: porTipo.story.id, mediaId: storyId });
    console.log('');
  } else if (erro2207077) {
    console.log('[2/3] Story saltado (rate limit detectado no reel)\n');
  }

  // ─── Feed ───
  // [FIX] Feed desativado para evitar rate limit 2207051 (3 formatos no mesmo slot)
  if (porTipo.feed) {
    console.log('[3/3] Feed saltado (desativado para evitar rate limit)\n');
  }

  const agora = new Date().toISOString();

  if (publicados.length === 0) {
    console.log('═══════════════════════════════════════════════════════════');
    if (erro2207082 && !erro2207077) {
      console.log('  2207082 - COOLDOWN 5 min (retry automatico)');
      db.prepare(`
        UPDATE products
        SET status = 'COOLDOWN',
            error = 'retry_2207082',
            updated_at = datetime('now')
        WHERE id = ?
      `).run(produto.id);
    } else if (erro2207077) {
      const tentativas = (produto.attempts ?? 0) + 1;
      const nivelIdx = Math.min(tentativas, HORAS_BACKOFF_NIVEIS.length) - 1;
      const horas = HORAS_BACKOFF_NIVEIS[nivelIdx];
      console.log(`  RATE LIMIT DETECTADO — produto em backoff ${horas}h (tentativa ${tentativas})`);
      db.prepare(`
        UPDATE products
        SET status = 'COOLDOWN',
            error = 'rate_limit_2207077',
            attempts = COALESCE(attempts, 0) + 1,
            updated_at = datetime('now')
        WHERE id = ?
      `).run(produto.id);

      // [SLOTS] Marcar slot como pendente para retry
      if (slotParaPublicar) {
        setPending(slotParaPublicar);
        const proximo = proximoBackoff((getPending()?.retry_count ?? 1));
        console.log(`  [slot] Slot ${slotParaPublicar} guardado. Retry em ${proximo} min.`);
      }
    } else {
      console.log('  NADA FOI PUBLICADO — produto mantido como READY');
    }
    console.log('═══════════════════════════════════════════════════════════');
    return;
  }

  for (const p of publicados) {
    db.prepare(`UPDATE renders SET status = 'POSTED', posted_at = ?, ig_media_id = ? WHERE id = ?`).run(agora, p.mediaId, p.id);
  }

  const proxima = proximaVariacao(variacao);
  const novoVariationsDone = (produto.variations_done ?? 0) + 1;
  const novoStatus = proxima === null ? 'ARCHIVED' : 'COOLDOWN';

  db.prepare(`
    UPDATE products
    SET status = ?, last_variation = ?, variations_done = ?,
        next_variation = COALESCE(?, next_variation),
        last_posted_at = ?, updated_at = datetime('now'),
        error = NULL, attempts = 0
    WHERE id = ?
  `).run(novoStatus, variacao, novoVariationsDone, proxima, agora, produto.id);

  db.prepare(`
    INSERT INTO posts_log (product_id, turno, source, category, ig_media_id)
    VALUES (?, 'manual', ?, ?, ?)
  `).run(produto.id, produto.source, produto.category, reelId ?? storyId ?? feedId ?? '');

  db.prepare(`
    INSERT INTO category_rotation (category, product_id) VALUES (?, ?)
  `).run(produto.category, produto.id);

  // [SLOTS] Publicou com sucesso — limpar estado pendente
  clearPending();

  // [SLOTS] Marcar slot como usado hoje (para nao repetir)
  if (slotParaPublicar) {
    markSlotUsado(slotParaPublicar);
    console.log(`  [slot] Slot ${slotParaPublicar} marcado como usado`);
  }

  console.log('═══════════════════════════════════════════════════════════');
  console.log(`  ${publicados.length} formato(s) publicados`);
  console.log('═══════════════════════════════════════════════════════════');
  console.log(`  Reel:  ${reelId || '—'}`);
  console.log(`  Story: ${storyId || '—'}`);
  console.log(`  Feed:  ${feedId || '—'}`);
  console.log(`  Estado: ${novoStatus}${proxima ? ` (proxima: ${proxima})` : ' (esgotou)'}`);
}

main().catch((err) => {
  console.error('\nERRO FATAL:', err.message || err);
  process.exit(1);
});

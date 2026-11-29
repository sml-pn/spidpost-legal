/**
 * renderer.ts
 * ──────────────────────────────────────────────────────────────────────
 * Gera 3 formatos por produto usando a variação correta (next_variation).
 * ──────────────────────────────────────────────────────────────────────
 */

import fs from 'node:fs/promises';
import { SELO_FIXO, CTA_FIXO } from '../config/brand.js';
import path from 'node:path';
import { db, type Variacao, ANGULOS } from '../lib/db.js';
import { gerarRoteiro } from '../services/gemini.js';
import { gerarAudio, VOZ_POR_VARIACAO } from '../services/tts.js';
import { baixarImagem, montarVideo, montarFeed } from '../services/ffmpeg.js';
import { uploadImageKit } from '../services/imagekit.js';

async function uploadComRetry(path: string, folder: string, nome: string): Promise<string> {
  for (let i = 1; i <= 5; i++) {
    try {
      return await uploadImageKit(path, folder);
    } catch (e: any) {
      const msg = e.message || '';
      // [ANTI-ERRO] Detecta se a cota do ImageKit estourou (Erro 403, 429 ou mensagens de limite)
      if (msg.includes('403') || msg.includes('429') || msg.includes('quota') || msg.includes('limit')) {
        throw new Error('IMAGEKIT_QUOTA_EXCEEDED: ' + msg);
      }
      console.log(`  [imagekit] Falha no upload do ${nome} (tentativa ${i}/5): ${msg}`);
      if (i < 3) await new Promise(r => setTimeout(r, i * 5000));
    }
  }
  throw new Error(`Upload do ${nome} falhou apos 5 tentativas`);
}

// [LIMPEZA] Confirma que o ficheiro esta mesmo no ImageKit (pede o original, sem gastar o limite de video)
async function confirmarNoImageKit(url: string): Promise<boolean> {
  const u = /\.mp4(\?|$)/.test(url) && !/[?&]tr=/.test(url) ? url + (url.includes('?') ? '&' : '?') + 'tr=orig-true' : url;
  for (let i = 1; i <= 3; i++) {
    try {
      const r = await fetch(u, { headers: { Range: 'bytes=0-0' }, signal: AbortSignal.timeout(15000) });
      if (r.status === 200 || r.status === 206) return true;
    } catch {}
    await new Promise((res) => setTimeout(res, i * 2000));
  }
  return false;
}

const RENDERS_DIR = path.join(process.cwd(), 'renders');
const TEMP_DIR = path.join(RENDERS_DIR, 'temp');
const REELS_DIR = path.join(RENDERS_DIR, 'reels');
const FEED_DIR = path.join(RENDERS_DIR, 'feed');
const STORIES_DIR = path.join(RENDERS_DIR, 'stories');

async function garantirPastas() {
  for (const dir of [TEMP_DIR, REELS_DIR, FEED_DIR, STORIES_DIR]) {
    await fs.mkdir(dir, { recursive: true });
  }
}

async function main() {
  console.log('Renderer iniciado...\n');
  await garantirPastas();
  // [LIMPEZA] Varredura inicial: remove residuos de execucoes interrompidas (o registo no banco so e criado depois do upload)
  for (const _d of [TEMP_DIR, REELS_DIR, FEED_DIR, STORIES_DIR]) {
    for (const _n of await fs.readdir(_d).catch(() => [] as string[])) await fs.unlink(path.join(_d, _n)).catch(() => {});
  }

  const produto = db.prepare(`
    SELECT * FROM products
    WHERE status = 'PENDING'
      AND (error IS NULL OR error != 'sem_imagem') AND removed_from_ml = 0
    ORDER BY created_at ASC
    LIMIT 1
  `).get() as any;

  if (!produto) {
    console.log('Nenhum produto PENDING ativo.');
    return;
  }

  // [FIX] Se ja tem renders READY desta variacao, nao gerar duplicados
  const variacaoAtual = (produto.next_variation ?? 'A') as Variacao;
  const jaTemRender = db.prepare(
    `SELECT COUNT(*) as c FROM renders WHERE product_id = ? AND variation = ? AND status = 'READY'`
  ).get(produto.id, variacaoAtual) as { c: number };

  if (jaTemRender.c > 0) {
    console.log('[SKIP] Produto ' + produto.id + ' ja tem ' + jaTemRender.c + ' render(s) READY para variacao ' + variacaoAtual);
    db.prepare(`UPDATE products SET status = 'READY', updated_at = datetime('now') WHERE id = ? AND status = 'PENDING'`).run(produto.id);
    return;
  }

  console.log(`Produto: [${produto.category}] ${produto.name}`);
  console.log(`Preco: R$ ${produto.price}`);

  // Se o produto acabou de ser colocado na fila (var A) mas já existem outros A na fila,
  // forçamos uma variação diferente para não repetir a voz.
  let variacao = (produto.next_variation ?? 'A') as Variacao;
  if (variacao === 'A' && (produto.variations_done ?? 0) === 0) {
    const totalA = db.prepare("SELECT COUNT(*) as n FROM products WHERE status='READY' AND next_variation='A'").get() as any;
    const totalB = db.prepare("SELECT COUNT(*) as n FROM products WHERE status='READY' AND next_variation='B'").get() as any;
    const totalC = db.prepare("SELECT COUNT(*) as n FROM products WHERE status='READY' AND next_variation='C'").get() as any;
    
    if (totalA.n > totalB.n && totalA.n > totalC.n) variacao = 'B';
    else if (totalB.n > totalC.n) variacao = 'C';
    
    if (variacao !== produto.next_variation) {
      console.log(`  [voz] Variação A estava repetida. A mudar para ${variacao} para variar a voz.`);
      db.prepare("UPDATE products SET next_variation = ? WHERE id = ?").run(variacao, produto.id);
    }
  }
  console.log(`Variacao: ${variacao} (${ANGULOS[variacao]})`);
  console.log(`Ja publicou: ${produto.variations_done ?? 0}x\n`);

  const audioPath = path.join(TEMP_DIR, `audio-${produto.id}-${variacao}.mp3`);
  const imagemPath = path.join(TEMP_DIR, `img-${produto.id}.jpg`);
  const reelPath = path.join(REELS_DIR, `reel-${produto.id}-${variacao}.mp4`);
  const storyPath = path.join(STORIES_DIR, `story-${produto.id}-${variacao}.mp4`);
  const feedPath = path.join(FEED_DIR, `feed-${produto.id}-${variacao}.jpg`);
  let _manter = false;

  try {
    console.log('[1/5] Gerando roteiro via Gemini...');
    const roteiro = await gerarRoteiro({
    descricao: (produto as any).description || (produto as any).descricao || null,
      nome: produto.name,
      preco: produto.price,
      precoOriginal: produto.original_price,
      categoria: produto.category,
      variacao,
    });
    console.log(`  Fala: ${roteiro.fala.slice(0, 80)}...`);
    console.log(`  Estilo: ${roteiro.estilo} | Cor: ${roteiro.cor}`);

    console.log('\n[2/5] Gerando audio via Edge TTS...');
    // [INTELIGÊNCIA] Forçar voz feminina para produtos de saúde, beleza ou vitaminas
    let voz = VOZ_POR_VARIACAO[variacao];
    const termoLower = ((produto.name || '') + ' ' + (produto.category || '')).toLowerCase();
    const isSaude = termoLower.includes('vitamina') || termoLower.includes('remédio') || termoLower.includes('suplemento') || termoLower.includes('saúde') || termoLower.includes('beleza');
    if (isSaude) {
      voz = 'pt-BR-FranciscaNeural'; // Voz feminina acolhedora
      console.log('  [tts] Produto de saúde/beleza detectado: a forçar voz feminina.');
    }
    console.log(`  [tts] Voz: ${voz}`);
    await gerarAudio({ texto: roteiro.fala, outputPath: audioPath, voice: voz });
    console.log('  OK');

    console.log('\n[3/5] Baixando imagem...');
    await baixarImagem(produto.thumbnail, imagemPath);
    console.log('  OK');

    console.log('\n[4/5] Gerando formatos...');
    await montarVideo({
      imagemPath, audioPath,
      titulo: produto.name, preco: produto.price,
      outputPath: reelPath, formato: 'reel',
      estilo: roteiro.estilo, cor: roteiro.cor,
      selo: SELO_FIXO, beneficios: roteiro.beneficios, cta: CTA_FIXO, categoria: produto.category,
    });
    await montarVideo({
      imagemPath, audioPath,
      titulo: produto.name, preco: produto.price,
      outputPath: storyPath, formato: 'story',
      estilo: roteiro.estilo, cor: roteiro.cor,
      selo: SELO_FIXO, beneficios: roteiro.beneficios, cta: CTA_FIXO, categoria: produto.category,
    });
    await montarFeed({
      imagemPath,
      titulo: produto.name, preco: produto.price,
      outputPath: feedPath,
      estilo: roteiro.estilo, cor: roteiro.cor,
      selo: SELO_FIXO, beneficios: roteiro.beneficios, cta: CTA_FIXO, categoria: produto.category,
    });

    console.log('\n[5/5] Upload ImageKit + registrando no banco...');
    const reelUrl = await uploadComRetry(reelPath, 'reels', 'reel');
    const storyUrl = await uploadComRetry(storyPath, 'stories', 'story');
    const feedUrl = await uploadComRetry(feedPath, 'feed', 'feed');
    const _conf = await Promise.all([confirmarNoImageKit(reelUrl), confirmarNoImageKit(storyUrl), confirmarNoImageKit(feedUrl)]);
    if (!_conf.every(Boolean)) { _manter = true; console.log('  [limpeza] ATENCAO: upload nao confirmado no ImageKit - ficheiros locais mantidos'); }

    const insertRender = db.prepare(`
      INSERT INTO renders
        (product_id, variation, reel_path, reel_url, caption, hashtags, status, variation_angle, image_used, price_rendered)
      VALUES (?, ?, ?, ?, ?, ?, 'READY', ?, ?, ?)
    `);
    const angulo = ANGULOS[variacao];
    insertRender.run(produto.id, variacao, reelPath, reelUrl, roteiro.legenda, roteiro.hashtags.join(' '), angulo, produto.thumbnail, produto.price);
    insertRender.run(produto.id, variacao, storyPath, storyUrl, roteiro.legenda, roteiro.hashtags.join(' '), angulo, produto.thumbnail, produto.price);
    insertRender.run(produto.id, variacao, feedPath, feedUrl, roteiro.legenda, roteiro.hashtags.join(' '), angulo, produto.thumbnail, produto.price);

    db.prepare(`
      UPDATE products
      SET status = 'READY', variation_used = variation_used + 1, updated_at = datetime('now')
      WHERE id = ?
    `).run(produto.id);

    console.log('  3 renders registrados');
    console.log('\nSUCESSO!');
  } finally {
    await fs.unlink(imagemPath).catch(() => {});
    await fs.unlink(audioPath).catch(() => {});
    if (!_manter) {
      for (const _f of [reelPath, storyPath, feedPath]) await fs.unlink(_f).catch(() => {});
      for (const _n of await fs.readdir(TEMP_DIR).catch(() => [] as string[])) await fs.unlink(path.join(TEMP_DIR, _n)).catch(() => {});
      console.log('  [limpeza] videos, imagens e audios locais apagados (upload confirmado no ImageKit)');
    }
    console.log('\nTemporarios limpos.');
  }
}

main().catch((err) => {
  console.error('\nERRO FATAL:', err.message || err);
  process.exit(1);
});

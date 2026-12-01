/**
 * harvester.ts
 * ──────────────────────────────────────────────────────────────────────
 * Lê favoritos do ML, sincroniza com o banco E gera links de afiliado
 * automaticamente usando AfiliMax.
 *
 * Fluxo:
 *   1. Lê favoritos via API do ML
 *   2. Deteta removidos
 *   3. Para cada favorito NOVO:
 *      a. Extrai dados (nome, preço, imagem)
 *      b. Gera link de afiliado (AfiliMax)
 *      c. Guarda no banco já com o link correto
 * ──────────────────────────────────────────────────────────────────────
 */

import fs from 'node:fs';
import path from 'node:path';
import { getBookmarks, getItem } from '../services/mercadolivre.js';
import { db } from '../lib/db.js';

const COOKIES_PATH = path.join(process.cwd(), 'cookies-ml.json');
const TAG_AFILIADO = 'pesa9076122';

type Cookie = { name: string; value: string; domain?: string; path?: string };

function lerCookies(): Cookie[] | null {
  if (!fs.existsSync(COOKIES_PATH)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(COOKIES_PATH, 'utf-8'));
    const lista = Array.isArray(raw) ? raw : (raw.cookies ?? []);
    const cookies = lista
      .filter((c: any) => c.name && c.value)
      .map((c: any) => ({ name: c.name, value: c.value, domain: c.domain, path: c.path }));
    return cookies.length > 0 ? cookies : null;
  } catch {
    return null;
  }
}

async function gerarLinkAfiliado(
  provider: any,
  url: string
): Promise<string | null> {
  try {
    const link = await provider.createAffiliateUrl(url);
    return typeof link === 'string' && link.length > 0 ? link : null;
  } catch (err) {
    console.log(`      Aviso: ${(err as Error).message.slice(0, 80)}`);
    return null;
  }
}

async function main() {
  console.log('Harvester iniciado...\n');

  // ─── Preparar provider de afiliado ───
  let provider: any = null;
  const cookies = lerCookies();

  if (cookies) {
    console.log(`OK ${cookies.length} cookies de afiliado carregados`);
    const { MercadoLivreProvider } = await import('@afilimax/mercado-livre-provider');
    provider = new (MercadoLivreProvider as any)({
      tag: TAG_AFILIADO,
      cookies: cookies,
    });
  } else {
    console.log('ATENCAO: cookies-ml.json nao encontrado.');
    console.log('   Links de afiliado NAO serao gerados (usa links normais).');
    console.log('   Corre primeiro: npx tsx login-ml.ts');
  }
  console.log('');

  // ─── 1. Ler favoritos ───
  const bookmarks = await getBookmarks();
  console.log(`${bookmarks.length} favoritos no ML\n`);

  const idsAtuais = new Set(bookmarks.map((b) => b.item_id));

  // ─── 2. Detetar removidos ───
  const todosNoBanco = db.prepare(`
    SELECT id, external_id, name FROM products
    WHERE source = 'mercadolivre' AND removed_from_ml = 0
  `).all() as any[];

  let removidos = 0;
  const stmtRemover = db.prepare(`
    UPDATE products SET removed_from_ml = 1, updated_at = datetime('now')
    WHERE id = ?
  `);

  for (const p of todosNoBanco) {
    if (!idsAtuais.has(p.external_id)) {
      stmtRemover.run(p.id);
      removidos++;
      console.log(`  X   [REMOVIDO] ${p.name.slice(0, 60)}`);
    }
  }

  if (removidos > 0) console.log(`\n  ${removidos} marcados como removidos\n`);

  // ─── 3. Adicionar favoritos novos ───
  let novos = 0;
  let ignorados = 0;
  let falhas = 0;
  let comAfiliado = 0;

  let captchaCount = 0;
for (const bm of bookmarks) {
  if (captchaCount >= 3) {
    console.log('');
    console.log('═══════════════════════════════════════════════════════════');
    console.log('  ⛔ 3 CAPTCHAS — HARVEST ABORTADO');
    console.log('═══════════════════════════════════════════════════════════');
    console.log('  Aguarda 24-48h ou usa Apify.');
    console.log('═══════════════════════════════════════════════════════════');
    break;
  }
    try {
      const existe = db.prepare(`
        SELECT id FROM products WHERE source = 'mercadolivre' AND external_id = ?
      `).get(bm.item_id);

      if (existe) {
        // [FIX] Atualizar preco se nao foi atualizado nas ultimas 24h
        const precisaAtualizar = db.prepare(
          "SELECT 1 FROM products WHERE id = ? AND (price_checked_at IS NULL OR datetime(price_checked_at) < datetime('now', '-1 day'))"
        ).get(existe.id);
        
        if (precisaAtualizar) {
          try {
            const item = await getItem(bm.item_id);
            if (item && item.price > 0 && !/Por seguran|complete esta etapa/.test(item.title || '')) {
              db.prepare(
                "UPDATE products SET price = ?, original_price = ?, price_checked_at = datetime('now'), updated_at = datetime('now') WHERE id = ?"
              ).run(item.price, item.original_price, existe.id);
              
              const desc = item.original_price && item.original_price > item.price
                ? "[-" + Math.round((1 - item.price / item.original_price) * 100) + "%]"
                : "[sem desc]";
              console.log("  ATUALIZADO [" + bm.item_id + "] R$ " + item.price.toFixed(2) + " " + desc);
            }
          } catch (e) {
            console.log("  FALHA ao atualizar " + bm.item_id + ": " + (e as Error).message);
          }
        }
        ignorados++;
        if (precisaAtualizar) await new Promise((r) => setTimeout(r, 1500 + Math.floor(Math.random() * 1500)));
        continue;
      }

      const t0 = Date.now();
      const item = await getItem(bm.item_id);
      const duracao = Date.now() - t0;

      if (!item) {
        falhas++;
        if (duracao > 5000) {
          captchaCount++;
          console.log(`  X   ${bm.item_id} - captcha (${captchaCount}/3)`);
        } else {
          console.log(`  X   ${bm.item_id} - inexistente`);
        }
        continue;
      }

      // ─── Gerar link de afiliado ───
      let linkFinal = item.permalink;
      if (provider) {
        const linkAfiliado = await gerarLinkAfiliado(provider, item.permalink);
        if (linkAfiliado) {
          linkFinal = linkAfiliado;
          comAfiliado++;
        }
      }

      // [FIX] Validar produto antes de inserir
      if (!item.price || item.price <= 0) {
        console.log(`  ⚠️ Preço inválido (R$ ${item.price}) para ${item.title.slice(0, 40)}. Ignorando.`);
        falhas++;
        continue;
      }
      if (!item.thumbnail || item.thumbnail === '') {
        console.log(`  ⚠️ Imagem inválida para ${item.title.slice(0, 40)}. Ignorando.`);
        falhas++;
        continue;
      }
      if (item.title.includes('Por segurança') || item.title.includes('complete esta etapa')) {
        console.log(`  🚨 Página de CAPTCHA identificada como produto. Ignorando.`);
        captchaCount++;
        continue;
      }

      db.prepare(`
        INSERT INTO products
          (external_id, source, name, price, original_price, thumbnail,
           affiliate_url, category, category_raw, status, next_variation, updated_at)
        VALUES (?, 'mercadolivre', ?, ?, ?, ?, ?, ?, ?, 'PENDING', CASE (ABS(RANDOM()) % 3) WHEN 0 THEN 'A' WHEN 1 THEN 'B' ELSE 'C' END, datetime('now'))
      `).run(
        item.id, item.title, item.price, item.original_price,
        item.thumbnail, linkFinal, item.category, item.category_raw
      );

      novos++;
      const tag = linkFinal.includes('meli.la') ? '[AFILIADO]' : '[normal]';
      console.log(`  OK  ${tag} [${item.category}] ${item.title.slice(0, 50)} - R$ ${item.price}`);

      await new Promise((r) => setTimeout(r, 1500));
    } catch (err) {
      falhas++;
      console.error(`  ERRO ${bm.item_id}: ${(err as Error).message}`);
    }
  }

  // ─── 4. Resumo ───
  console.log(`\nResultado:`);
  console.log(`  ${novos} novos (${comAfiliado} com link afiliado)`);
  console.log(`  ${ignorados} ja existiam`);
  console.log(`  ${removidos} removidos`);
  console.log(`  ${falhas} falhas`);

  const total = db.prepare(`
    SELECT
      SUM(CASE WHEN removed_from_ml = 0 THEN 1 ELSE 0 END) as ativos,
      SUM(CASE WHEN affiliate_url LIKE '%meli.la%' THEN 1 ELSE 0 END) as com_afiliado
    FROM products
  `).get() as any;

  console.log(`\nTotal:`);
  console.log(`  ${total.ativos} ativos no banco`);
  console.log(`  ${total.com_afiliado} com link de afiliado`);
}

main().catch((err) => {
  console.error('Erro fatal:', err);
  process.exit(1);
});
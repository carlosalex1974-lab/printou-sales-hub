const dns = require('dns');
dns.setServers(['8.8.8.8', '1.1.1.1']);
const fs = require('fs');
const { MongoClient } = require('C:/Users/carlo/Documents/codigo/printou-sales-hub/node_modules/mongodb');

// 🔒 FIREWALL ABSOLUTO READ-ONLY NO MERCADO LIVRE (bloqueia qualquer método != GET em api.mercadolibre.com)
const _origFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = async (input, init) => {
  const urlStr = typeof input === 'string' ? input : (input?.url || '');
  const method = String(init?.method || (typeof input === 'object' && input?.method) || 'GET').toUpperCase();
  if (urlStr.includes('api.mercadolibre.com') && method !== 'GET') {
    throw new Error(`🛑 [ML READ-ONLY FIREWALL] BLOQUEADO ${method} em ${urlStr}`);
  }
  return _origFetch(input, init);
};

// Carrega MONGO_URI do script existente sem expor em logs
const checkupSrc = fs.readFileSync('C:/Users/carlo/Documents/codigo/printou-sales-hub/scripts/daily_system_checkup.cjs', 'utf8');
const MONGO_URI = checkupSrc.match(/const MONGO_URI = '([^']+)'/)[1];

const DEPOSIT_ID = 14889156447;
const VIRTUAL_3D_STOCK = 99;
const CAT_3D_DECOR = 14942536; // Categoria dedicada "Decoracao e Organizacao 3D" (Shopee 101165 + TikTok 600299)
const SHOPEE_3D_CUSTOM_FIELDS = [
  { idCampoCustomizado: 14989552, valor: '370734724' },       // Bluetooth 3D Decor = Não
  { idCampoCustomizado: 14989555, valor: 'Printou3D' },       // Modelo 3D Decor
  { idCampoCustomizado: 14989558, valor: 'PrintouStudio3D' }, // Fabricante 3D Decor
  { idCampoCustomizado: 14989561, valor: '000000000000' }     // Anatel 3D Decor
];
const sleep = ms => new Promise(r => setTimeout(r, ms));

const isRealFilamentName = (name) =>
  /\b(filamento|refil|refill|fios\s+pla|elegoo|fusionx|soleyin|bambu\s*lab|bamboo\s*lab|polymaker|sunlu|kexcelled|creality\s+cr-?petg|cr-?petg|esun|voolt)\b/i.test(name || '')
  && !/\b(suporte|organizador|bandeja|t[aá]bua|tigela|travessa|calcadeira|cal[cç]ador|placa\s+base|mesa\s+impressora|expositor|frase\s+motivacional|palavra\s+de\s+mesa|porta\s+|hotend|bico|ferramenta|chaveiro|capa|tampa|adaptador|caixa|lumin[aá]ria|vaso|decora|natal|noel|alfabeto|action|boneco|miniatura|pei\b)\b/i.test(name || '');
const isPartOrResale = (name) => /\b(placa\s+base|hotend|bico|mesa\s+impressora|pei\b|etiquetas\s+tag|nfc213|\bnfc\b)\b/i.test(name || '');

async function blingReq(method, path, token, body = null) {
  for (let i = 0; i < 5; i++) {
    const opts = {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' }
    };
    if (body !== null) opts.body = JSON.stringify(body);
    try {
      const r = await fetch(`https://api.bling.com.br/Api/v3${path}`, opts);
      if (r.status === 429) { await sleep(1500 + i * 500); continue; }
      const txt = await r.text();
      try { return { ok: r.ok, status: r.status, data: txt ? JSON.parse(txt) : null }; }
      catch { return { ok: r.ok, status: r.status, data: txt }; }
    } catch (e) {
      if (i === 4) return { ok: false, status: 0, data: e.message };
      await sleep(1000);
    }
  }
  return { ok: false, status: 429, data: 'Rate limit' };
}

function estimate3dPackage(title) {
  const t = String(title || '').toLowerCase();
  if (/25\s*cm|23\s*cm|suporte\s+de\s+bolo/.test(t)) {
    return { pesoLiquido: 0.28, pesoBruto: 0.38, largura: 26, altura: 12, profundidade: 26 };
  }
  if (/19\s*x\s*19|20\s*cm|bandeja|caixa\s+decorativa|tigela|travessa|alimentador/.test(t)) {
    return { pesoLiquido: 0.22, pesoBruto: 0.32, largura: 22, altura: 12, profundidade: 22 };
  }
  if (/17\s*x\s*17|alfabeto|kit\s+0?6|porta\s+lata|caneca/.test(t)) {
    return { pesoLiquido: 0.16, pesoBruto: 0.25, largura: 18, altura: 12, profundidade: 18 };
  }
  // Suportes, porta-canetas, expositores compactos
  return { pesoLiquido: 0.12, pesoBruto: 0.20, largura: 16, altura: 12, profundidade: 16 };
}

(async () => {
  const pilotList = JSON.parse(fs.readFileSync('C:/Users/carlo/.gemini/antigravity/brain/5202ca4b-d656-4d57-9c82-abff124b7237/scratch/top25_3d_pilot.json', 'utf8'));
  const client = new MongoClient(MONGO_URI);
  await client.connect();
  const col = client.db('printou').collection('system');
  const doc = await col.findOne({ _id: 'main' });

  const mlToken = doc.credentials?.mercadolivre?.accessToken;
  const blingToken = doc.credentials?.bling?.accessToken;
  if (!mlToken || !blingToken) throw new Error('Tokens ML ou Bling ausentes');

  const products = doc.products || [];
  const results = [];
  let okCount = 0;
  let errCount = 0;

  console.log(`=== PREPARANDO PILOTO RAPIDO: ${pilotList.length} PRODUTOS 3D PUROS NO BLING (VITRINE = ${VIRTUAL_3D_STOCK} UN | HUB = 0) ===`);

  for (let i = 0; i < pilotList.length; i++) {
    const item = pilotList[i];
    const mlbId = String(item.mlb).trim().toUpperCase();

    // Trava dupla anti-filamento / anti-peça de revenda
    if (isRealFilamentName(item.title) || isPartOrResale(item.title)) {
      console.log(`  [SKIP SAFETY] ${mlbId} bloqueado pela trava anti-filamento: ${item.title}`);
      continue;
    }

    // 1. Ler anúncio completo no ML (100% GET)
    const [mlItemRes, mlDescRes] = await Promise.all([
      fetch(`https://api.mercadolibre.com/items/${mlbId}`, { headers: { Authorization: `Bearer ${mlToken}` } }),
      fetch(`https://api.mercadolibre.com/items/${mlbId}/description`, { headers: { Authorization: `Bearer ${mlToken}` } })
    ]);
    if (!mlItemRes.ok) {
      console.log(`  [ERR ML] ${mlbId}: HTTP ${mlItemRes.status}`);
      errCount++;
      results.push({ mlbId, ok: false, reason: `ML HTTP ${mlItemRes.status}` });
      continue;
    }
    const mlItem = await mlItemRes.json();
    const mlDesc = mlDescRes.ok ? await mlDescRes.json() : {};

    const title = String(mlItem.title || item.title).trim();
    if (isRealFilamentName(title) || isPartOrResale(title)) {
      console.log(`  [SKIP SAFETY LIVE] ${mlbId}: ${title}`);
      continue;
    }

    const price = parseFloat(mlItem.price) || parseFloat(item.price) || 49.99;
    const rawDesc = String(mlDesc.plain_text || mlDesc.text || '').trim();
    const desc = rawDesc.length >= 40
      ? rawDesc
      : `${title}\n\nPeça exclusiva produzida em impressão 3D de alta precisão pela PrintouStudio3D em PLA Premium.\n\n• Acabamento detalhado e resistente\n• Fabricação própria PrintouStudio3D\n• Envio seguro e bem embalado`;
    // Filtra imagens < 320px para garantir compatibilidade 100% com TikTok Shop (>= 300x300) e Shopee 02
    const pictures = (mlItem.pictures || []).filter(p => {
      const [w, h] = String(p.size || '500x500').split('x').map(Number);
      return w >= 320 && h >= 320;
    }).slice(0, 8).map(p => ({
      link: String(p.secure_url || p.url || '').replace(/\.webp$/i, '.jpg')
    })).filter(p => p.link.startsWith('http'));

    const pkg = estimate3dPackage(title);

    // 2. Verificar se já existe no Bling pelo SKU MLB
    const bSearch = await blingReq('GET', `/produtos?codigo=${encodeURIComponent(mlbId)}`, blingToken);
    await sleep(320);
    let existingId = bSearch.data?.data?.[0]?.id || item.inBling?.id || null;

    // Montar ficha limpa 3D na categoria dedicada Decoracao e Organizacao 3D (14942536) + 4 campos exclusivos Shopee 02
    const blingPayload = {
      nome: title,
      codigo: mlbId,
      preco: price,
      tipo: 'P',
      situacao: 'A',
      formato: 'S',
      unidade: 'UN',
      marca: 'PrintouStudio3D',
      pesoLiquido: pkg.pesoLiquido,
      pesoBruto: pkg.pesoBruto,
      volumes: 1,
      itensPorCaixa: 1,
      descricaoCurta: desc.slice(0, 1500),
      descricaoComplementar: desc,
      categoria: { id: CAT_3D_DECOR },
      camposCustomizados: SHOPEE_3D_CUSTOM_FIELDS,
      dimensoes: {
        largura: pkg.largura,
        altura: pkg.altura,
        profundidade: pkg.profundidade,
        unidadeMedida: 1
      },
      midia: pictures.length > 0 ? { imagens: { imagensURL: pictures, externas: pictures } } : undefined
    };

    let finalBlingId = existingId;
    let saveRes;
    if (existingId) {
      saveRes = await blingReq('PUT', `/produtos/${existingId}`, blingToken, blingPayload);
    } else {
      saveRes = await blingReq('POST', '/produtos', blingToken, blingPayload);
      if (saveRes.ok && saveRes.data?.data?.id) finalBlingId = saveRes.data.data.id;
    }
    await sleep(380);

    if (!saveRes.ok || !finalBlingId) {
      console.log(`  [ERR BLING] ${mlbId}: HTTP ${saveRes.status} ${JSON.stringify(saveRes.data).slice(0, 160)}`);
      errCount++;
      results.push({ mlbId, title, ok: false, reason: `Bling HTTP ${saveRes.status}` });
      continue;
    }

    // 3. Definir estoque virtual de vitrine = 99 un EXCLUSIVAMENTE neste produto 3D no Bling
    const stkRes = await blingReq('POST', '/estoques', blingToken, {
      produto: { id: Number(finalBlingId) },
      deposito: { id: DEPOSIT_ID },
      operacao: 'B',
      quantidade: VIRTUAL_3D_STOCK,
      observacoes: 'Vitrine 3D sempre ativo (99 un) - Nao contabiliza no Hub'
    });
    await sleep(380);

    // 4. Atualizar registro no Hub (type='3d', stock=0 SEMPRE, alwaysInStock3d=true, sem filamentId!)
    let hp = products.find(p =>
      String(p.id).toUpperCase() === mlbId ||
      String(p.sku || '').toUpperCase() === mlbId ||
      (Array.isArray(p.externalIds) && p.externalIds.some(e => String(e).toUpperCase() === mlbId))
    );
    const thumb = pictures[0]?.link || '';
    if (hp) {
      hp.sku = mlbId;
      hp.type = '3d';
      hp.stock = 0; // NUNCA contabiliza estoque no Hub!
      hp.alertThreshold = 0;
      hp.blingId = Number(finalBlingId);
      hp.alwaysInStock3d = true;
      hp.price = price;
      if (thumb && !hp.image) hp.image = thumb;
      delete hp.filamentId;
    } else {
      hp = {
        id: mlbId,
        sku: mlbId,
        name: title,
        type: '3d',
        stock: 0, // NUNCA contabiliza estoque no Hub!
        alertThreshold: 0,
        acquisitionCost: 3.50,
        price,
        supplierId: 'Produção Própria 3D',
        image: thumb,
        blingId: Number(finalBlingId),
        alwaysInStock3d: true,
        externalIds: [mlbId]
      };
      products.push(hp);
    }

    okCount++;
    console.log(`  [${String(i + 1).padStart(2, '0')}/${pilotList.length}] OK ${mlbId} (Bling #${finalBlingId}) | R$${price.toFixed(2)} | ${pictures.length} fotos | ${pkg.largura}x${pkg.altura}x${pkg.profundidade}cm ${pkg.pesoBruto}kg | BlingStk=${stkRes.ok ? VIRTUAL_3D_STOCK : 'ERR'} | HubStk=0 | ${title.slice(0, 48)}`);
    results.push({
      mlbId,
      blingId: Number(finalBlingId),
      title,
      price,
      pics: pictures.length,
      pkg,
      catId: CAT_3D_DECOR,
      blingStockSet: stkRes.ok ? VIRTUAL_3D_STOCK : null,
      hubStock: 0,
      alwaysInStock3d: true,
      ok: true
    });
  }

  // Salva apenas a coleção products atualizada no MongoDB (mantendo vendas/despesas/filamentos intactos)
  await col.updateOne({ _id: 'main' }, { $set: { products } });

  const outPath = 'C:/Users/carlo/.gemini/antigravity/brain/5202ca4b-d656-4d57-9c82-abff124b7237/scratch/top25_3d_pilot_prepared.json';
  fs.writeFileSync(outPath, JSON.stringify({ preparedAt: new Date().toISOString(), okCount, errCount, results }, null, 2));
  console.log(`\n=== CONCLUIDO: ${okCount}/${pilotList.length} PRODUTOS 3D PRONTOS NO BLING (VITRINE ${VIRTUAL_3D_STOCK} UN | HUB STOCK = 0) | ERROS: ${errCount} ===`);
  await client.close();
})();

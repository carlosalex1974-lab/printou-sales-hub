import express from 'express';
import crypto from 'crypto';
import cors from 'cors';
import fs from 'fs';
import { MongoClient } from 'mongodb';
import path from 'path';
import { fileURLToPath } from 'url';
import { generateWeeklyAuditData, buildWeeklyAuditHtml, sendWeeklyAuditEmail } from './services/weeklyAuditService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// 🔒 FIREWALL ABSOLUTO MERCADO LIVRE (100% SOMENTE LEITURA):
// Bloqueia fisicamente qualquer PUT/POST/PATCH/DELETE para api.mercadolibre.com (exceto renovação /oauth/token)
const _originalGlobalFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = async (input, init) => {
    const urlStr = typeof input === 'string' ? input : (input?.url || '');
    const method = String(init?.method || (typeof input === 'object' && input?.method) || 'GET').toUpperCase();
    if (urlStr.includes('api.mercadolibre.com') && method !== 'GET' && !urlStr.includes('/oauth/token')) {
        console.error(`🛑 [ML READ-ONLY FIREWALL] BLOQUEADO ${method} em ${urlStr}`);
        throw new Error(`BLOQUEADO: Alteração (${method}) no Mercado Livre é estritamente proibida sem autorização.`);
    }
    return _originalGlobalFetch(input, init);
};

// 🛡️ CLASSIFICAÇÃO SEGURA: Filamento Real vs. Produto Impresso 3D (Sob Encomenda — Não Contabiliza Estoque)
const THREED_ALWAYS_IN_STOCK_QTY = 99;
const isRealFilamentName = (name) =>
    /\b(filamento|refil|refill|fios\s+pla|elegoo|fusionx|soleyin|bambu\s*lab|bamboo\s*lab|polymaker|sunlu|kexcelled|creality\s+cr-?petg|cr-?petg|esun|voolt)\b/i.test(name || '')
    && !/\b(suporte|organizador|bandeja|t[aá]bua|tigela|travessa|calcadeira|cal[cç]ador|placa\s+base|mesa\s+impressora|expositor|frase\s+motivacional|palavra\s+de\s+mesa|porta\s+|hotend|bico|ferramenta|chaveiro|capa|tampa|adaptador|caixa|lumin[aá]ria|vaso|decora|natal|noel|alfabeto|action|boneco|miniatura|pei\b)/i.test(name || '');
const is3dPrintedProduct = (p) => Boolean(p && (p.type === '3d' || p.type === 'print'));

const app = express();
const PORT = process.env.PORT || 3001;
const DB_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DB_DIR, 'db.json');

// Trava em memória para evitar concorrência/duplicação de webhooks
const activeLocks = new Set();

const uri = "mongodb://carlosalex1974_db_user:kPMDLXtyBwR4NUtd@ac-nbjwzq9-shard-00-00.zn8nyjr.mongodb.net:27017,ac-nbjwzq9-shard-00-01.zn8nyjr.mongodb.net:27017,ac-nbjwzq9-shard-00-02.zn8nyjr.mongodb.net:27017/printou?ssl=true&replicaSet=atlas-ph5ht3-shard-0&authSource=admin&retryWrites=true&w=majority";
const client = new MongoClient(uri);
let sysCol;
let dbMutex = Promise.resolve(); // Global mutex for DB operations

// Wrapper seguro para ler, modificar e salvar o banco de dados atomicamente (mutex FIFO sem deadlock)
async function withDbLock(callback) {
    let releaseLock;
    const lockPromise = new Promise(resolve => { releaseLock = resolve; });
    const prevMutex = dbMutex;
    dbMutex = prevMutex.then(() => lockPromise).catch(() => lockPromise);
    await prevMutex;
    try {
        return await callback();
    } finally {
        releaseLock();
    }
}

async function connectDB() {
    try {
        await client.connect();
        sysCol = client.db("printou").collection("system");
        console.log("✅ Conectado ao MongoDB Atlas!");
    } catch (e) {
        console.error("❌ Falha ao conectar ao MongoDB:", e.message);
        console.log("🔄 Tentando reconectar em 10 segundos...");
        setTimeout(connectDB, 10000);
    }
}
connectDB();


app.use(cors());
app.use(express.json({ limit: '50mb' }));

// Servir arquivos estáticos do React em produção
app.use(express.static(path.join(__dirname, 'dist')));
// Servir a pasta de imagens assets diretamente
app.use('/assets', express.static(path.join(__dirname, 'assets')));

// Banco de dados Mock Padrão Inicial
const DEFAULT_DB = {
    channels: [
        { id: 'ml1', name: 'printoustudio3d (Clássico)', commission: 12.0, fixedFee: 6.0, color: '#7C3AED', hasFreeShippingThreshold: true, freeShippingThreshold: 79.0, defaultSellerShippingCost: 19.90, defaultBelowThresholdShippingCost: 0.0 },
        { id: 'ml2', name: 'AlucarPrintoustudio3d (Premium)', commission: 19.5, fixedFee: 6.0, color: '#14B8A6', hasFreeShippingThreshold: true, freeShippingThreshold: 79.0, defaultSellerShippingCost: 19.90, defaultBelowThresholdShippingCost: 0.0 },
        { id: 'shopee', name: 'Shopee', commission: 14.0, fixedFee: 3.0, color: '#EE4D2D', hasFreeShippingThreshold: false, freeShippingThreshold: 0, defaultSellerShippingCost: 0.0, defaultBelowThresholdShippingCost: 0.0 },
        { id: 'tiktok', name: 'TikTok Shop', commission: 5.0, fixedFee: 0.0, color: '#fe0979', hasFreeShippingThreshold: false, freeShippingThreshold: 0, defaultSellerShippingCost: 0.0, defaultBelowThresholdShippingCost: 0.0 },
        { id: 'site', name: 'Site Próprio', commission: 3.99, fixedFee: 0.5, color: '#0088FF', hasFreeShippingThreshold: false, freeShippingThreshold: 0, defaultSellerShippingCost: 0.0, defaultBelowThresholdShippingCost: 0.0 },
        { id: 'direta', name: 'Venda Direta / Pix', commission: 0.0, fixedFee: 0.0, color: '#30D158', hasFreeShippingThreshold: false, freeShippingThreshold: 0, defaultSellerShippingCost: 0.0, defaultBelowThresholdShippingCost: 0.0 }
    ],
    suppliers: [],
    expenses: [],
    products: [],
    filaments: [],
    sales: [],
    monthlyClosings: [],
    integrationLogs: [],
    accounts: [
        { id: 'caixa-principal', name: 'Conta Bancária Principal', type: 'bank' },
        { id: 'mercado-pago', name: 'Mercado Pago', type: 'wallet' },
        { id: 'tiktok-shop', name: 'TikTok Shop', type: 'wallet' }
    ],
    transactions: [],
    credentials: {
        mercadolivre: { clientId: '', clientSecret: '', webhookUrl: 'http://localhost:3001/api/webhooks/mercadolivre', status: 'Não Sincronizado' },
        shopee: { shopId: '', apiKey: '', webhookUrl: 'http://localhost:3001/api/webhooks/shopee', status: 'Não Sincronizado' },
        site: { apiKey: '', apiSecret: '', webhookUrl: 'http://localhost:3001/api/webhooks/site', status: 'Não Sincronizado' },
        facebook: { accessToken: '', pageId: '1117637594770324', businessId: '1550133536629313', catalogId: '', status: 'Não Sincronizado' },
        tiny: { token: '', status: 'Não Sincronizado' },
        bling: { clientId: '63a2a2533ac106884f0781ab68a657a8d60a1143', clientSecret: 'd85edbaa46bd2878a94756749a3a0fbd90f019deb226b497c9f126b70aad', accessToken: '', refreshToken: '', expiresAt: null, status: 'Pendente' }
    },
    users: [
        { email: 'admin@printou.com', password: 'admin123', name: 'Administrador Printou', role: 'admin' },
        { email: 'operador@printou.com', password: 'printou123', name: 'Operador Printou', role: 'employee' }
    ]
};



// Helper para ler DB
async function readDb() {
    let db;
    try {
        if (!sysCol) throw new Error("Conexão com MongoDB não estabelecida.");
        const doc = await sysCol.findOne({_id: 'main'});
        db = doc || JSON.parse(JSON.stringify(DEFAULT_DB));
    } catch (e) {
        console.error("Erro no MongoDB, usando arquivo local db.json como fallback:", e.message);
        try {
            if (fs.existsSync(DB_FILE)) {
                db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
            } else {
                db = JSON.parse(JSON.stringify(DEFAULT_DB));
            }
        } catch(err) {
            db = JSON.parse(JSON.stringify(DEFAULT_DB));
        }
    }
    
    db.credentials = db.credentials || {};
    
    db.credentials.mercadolivre = db.credentials.mercadolivre || {};
    db.credentials.mercadolivre.clientId = process.env.ML_CLIENT_ID || db.credentials.mercadolivre.clientId || '';
    db.credentials.mercadolivre.clientSecret = process.env.ML_CLIENT_SECRET || db.credentials.mercadolivre.clientSecret || '';
    
    db.credentials.mercadolivre2 = db.credentials.mercadolivre2 || {};
    db.credentials.mercadolivre2.clientId = process.env.ML2_CLIENT_ID || db.credentials.mercadolivre2.clientId || '';
    db.credentials.mercadolivre2.clientSecret = process.env.ML2_CLIENT_SECRET || db.credentials.mercadolivre2.clientSecret || '';
    
    db.credentials.shopee = db.credentials.shopee || {};
    db.credentials.shopee.shopId = process.env.SHOPEE_SHOP_ID || db.credentials.shopee.shopId || '';
    db.credentials.shopee.apiKey = process.env.SHOPEE_API_KEY || db.credentials.shopee.apiKey || '';
    
    db.credentials.site = db.credentials.site || {};
    db.credentials.site.apiKey = process.env.SITE_API_KEY || db.credentials.site.apiKey || '';
    db.credentials.site.apiSecret = process.env.SITE_API_SECRET || db.credentials.site.apiSecret || '';

    db.credentials.facebook = db.credentials.facebook || {};
    db.credentials.facebook.accessToken = process.env.FB_ACCESS_TOKEN || db.credentials.facebook.accessToken || '';
    db.credentials.facebook.pageId = process.env.FB_PAGE_ID || db.credentials.facebook.pageId || '1117637594770324';
    db.credentials.facebook.businessId = process.env.FB_BUSINESS_ID || db.credentials.facebook.businessId || '1550133536629313';
    db.credentials.facebook.catalogId = process.env.FB_CATALOG_ID || db.credentials.facebook.catalogId || '';

    if (db.credentials.mercadolivre.clientId && db.credentials.mercadolivre.clientSecret) db.credentials.mercadolivre.status = 'Sincronizado';
    if (db.credentials.mercadolivre2.clientId && db.credentials.mercadolivre2.clientSecret) db.credentials.mercadolivre2.status = 'Sincronizado';
    if (db.credentials.shopee.shopId && db.credentials.shopee.apiKey) db.credentials.shopee.status = 'Sincronizado';
    if (db.credentials.site.apiKey && db.credentials.site.apiSecret) db.credentials.site.status = 'Sincronizado';
    if (db.credentials.facebook.accessToken) db.credentials.facebook.status = 'Sincronizado';
    else db.credentials.facebook.status = 'Nao Sincronizado';

    db.channels = db.channels || [];
    if (!db.channels.find(c => c.id === 'tiktok')) {
        db.channels.push({
            id: 'tiktok',
            name: 'TikTok Shop',
            commission: 5.0,
            fixedFee: 0.0,
            color: '#fe0979',
            hasFreeShippingThreshold: false,
            freeShippingThreshold: 0,
            defaultSellerShippingCost: 0.0,
            defaultBelowThresholdShippingCost: 0.0
        });
    }
    
    db.monthlyClosings = db.monthlyClosings || [];
    
    // Assegurar arrays do módulo de Caixa
    db.accounts = db.accounts || [];
    if (!db.accounts.find(a => a.id === 'caixa-principal')) {
        db.accounts.push({ id: 'caixa-principal', name: 'Conta Bancária Principal', type: 'bank' });
    }
    if (!db.accounts.find(a => a.id === 'mercado-pago')) {
        db.accounts.push({ id: 'mercado-pago', name: 'Mercado Pago', type: 'wallet' });
    }
    if (!db.accounts.find(a => a.id === 'shopee-wallet')) {
        db.accounts.push({ id: 'shopee-wallet', name: 'Shopee 02', type: 'wallet' });
    }
    if (!db.accounts.find(a => a.id === 'tiktok-shop')) {
        db.accounts.push({ id: 'tiktok-shop', name: 'TikTok Shop', type: 'wallet' });
    }
    db.transactions = db.transactions || [];
    
    return db;
}

// Proteção em memória para impedir que pollers concorrentes sobrescrevam tokens recém-renovados do Bling
let latestBlingCredentials = null;
let blingRefreshPromise = null;

// Helper para salvar DB com escrita atômica (opcionalmente salvando apenas os campos alterados via partialFields)
async function saveDb(updateData, partialFields = null) {
    if (latestBlingCredentials && updateData && updateData.credentials && updateData.credentials.bling) {
        const incomingExp = updateData.credentials.bling.expiresAt || 0;
        const latestExp = latestBlingCredentials.expiresAt || 0;
        if (latestExp > incomingExp) {
            updateData.credentials.bling = { ...latestBlingCredentials };
        }
    }
    let savedToMongo = false;
    try {
        if (sysCol) {
            const { _id, ...dataToSave } = updateData;
            if (Array.isArray(partialFields) && partialFields.length > 0) {
                const subset = {};
                for (const key of partialFields) {
                    if (dataToSave[key] !== undefined) subset[key] = dataToSave[key];
                }
                if (Object.keys(subset).length > 0) {
                    await sysCol.updateOne({_id: 'main'}, {$set: subset}, {upsert: true});
                }
            } else {
                await sysCol.updateOne({_id: 'main'}, {$set: dataToSave}, {upsert: true});
            }
            savedToMongo = true;
        } else {
            throw new Error("Conexão com MongoDB não estabelecida.");
        }
    } catch(e) {
        console.error("Erro ao salvar no MongoDB, salvando no arquivo local db.json:", e.message);
    }

    // Fallback ou backup local
    if (!savedToMongo) {
        try {
            if (!fs.existsSync(DB_DIR)) fs.mkdirSync(DB_DIR);
            fs.writeFileSync(DB_FILE, JSON.stringify(updateData, null, 2));
        } catch(err) {
            console.error("Erro ao escrever fallback local:", err);
        }
    }
}

// Alias para compatibilidade
const writeDb = saveDb;

// Endpoint para listar fechamentos mensais
app.get('/api/monthly-closings', async (req, res) => {
    try {
        const db = await readDb();
        res.json(db.monthlyClosings || []);
    } catch (error) {
        console.error("Erro ao ler fechamentos mensais:", error);
        res.status(500).json({ error: "Erro ao ler fechamentos" });
    }
});

app.post('/api/expenses', async (req, res) => {
    try {
        const { name, category, value, date, isRecurring, accountId } = req.body;
        if (!name || !category || !value || !date) {
            return res.status(400).json({ error: "Faltam campos obrigatórios." });
        }
        const db = await readDb();
        
        const newExpense = {
            id: Date.now().toString(),
            name, category, value: parseFloat(value), date,
            isRecurring: !!isRecurring,
            accountId: accountId || 'caixa-principal'
        };
        
        db.expenses.unshift(newExpense);
        
        // Registrar a transação de saída
        const newTransaction = {
            id: Date.now().toString() + '-exp',
            date: date,
            description: `Despesa: ${name} (${category})`,
            type: 'OUT',
            amount: parseFloat(value),
            accountId: newExpense.accountId,
            category: 'Despesa Administrativa'
        };
        db.transactions.unshift(newTransaction);
        
        await saveDb(db);
        res.json({ success: true, expense: newExpense });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: "Erro ao adicionar despesa." });
    }
});

// Endpoint para realizar fechamento mensal
app.post('/api/monthly-closings', async (req, res) => {
    try {
        const { month, grossRevenue, netProfit, totalExpenses, realNet, salesCount, stockMovementsCount, stockSnapshot } = req.body;
        
        if (!month) {
            return res.status(400).json({ error: "Mês é obrigatório" });
        }

        const db = await readDb();
        db.monthlyClosings = db.monthlyClosings || [];

        // Evitar duplicidade de fechamento para o mesmo mês
        if (db.monthlyClosings.some(c => c.month === month)) {
            return res.status(400).json({ error: `O mês ${month} já está fechado.` });
        }

        const closing = {
            id: 'close-' + Date.now(),
            month,
            closedAt: new Date().toISOString(),
            grossRevenue: parseFloat(grossRevenue) || 0,
            netProfit: parseFloat(netProfit) || 0,
            totalExpenses: parseFloat(totalExpenses) || 0,
            realNet: parseFloat(realNet) || 0,
            salesCount: parseInt(salesCount) || 0,
            stockMovementsCount: parseInt(stockMovementsCount) || 0,
            stockSnapshot: stockSnapshot || []
        };

        db.monthlyClosings.push(closing);
        await saveDb(db);

        res.json({ success: true, closing });
    } catch (error) {
        console.error("Erro ao registrar fechamento mensal:", error);
        res.status(500).json({ error: "Erro ao registrar fechamento" });
    }
});

const BLING_DEFAULT_DEPOSIT_ID = 14889156447; // Depósito padrão "Geral"

async function syncStockToBling(product, newSt, blingTokenOverride = null, sourceReason = 'SYNC') {
    try {
        const blingToken = blingTokenOverride || await getBlingValidAccessToken().catch(() => null);
        if (!blingToken) return false;

        const targetBlingIds = Array.from(new Set(
            [product.blingId, ...(Array.isArray(product.blingIds) ? product.blingIds : [])]
                .map(id => Number(id))
                .filter(id => Number.isFinite(id) && id > 0)
        ));

        if (targetBlingIds.length === 0) {
            const sku = String(product.sku || product.id || '').trim().toUpperCase();
            if (!sku) return false;
            const sr = await fetch(`https://api.bling.com.br/Api/v3/produtos?codigo=${encodeURIComponent(sku)}`, {
                headers: { 'Authorization': `Bearer ${blingToken}`, 'Accept': 'application/json' }
            }).catch(() => null);
            if (sr && sr.ok) {
                const sd = await sr.json();
                const foundId = Number(sd?.data?.[0]?.id) || null;
                if (foundId) {
                    product.blingId = foundId;
                    targetBlingIds.push(foundId);
                }
            }
        }
        if (targetBlingIds.length === 0) return false;

        const safeQty = Math.max(0, parseInt(newSt) || 0);
        let anyOk = false;

        for (let idx = 0; idx < targetBlingIds.length; idx++) {
            const bid = targetBlingIds[idx];
            if (idx > 0) await new Promise(res => setTimeout(res, 380));

            const sendOnce = () => fetch('https://api.bling.com.br/Api/v3/estoques', {
                method: 'POST',
                headers: { 'Authorization': `Bearer ${blingToken}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    produto: { id: bid },
                    deposito: { id: BLING_DEFAULT_DEPOSIT_ID },
                    operacao: 'B',
                    quantidade: safeQty,
                    observacoes: `Printou Sales Hub (${sourceReason})`
                })
            }).catch(() => null);

            let r = await sendOnce();
            if (r && r.status === 429) {
                await new Promise(res => setTimeout(res, 1100));
                r = await sendOnce();
            }

            if (r && r.ok) {
                anyOk = true;
                console.log(`[PROPAGATE-STOCK-BLING] (${sourceReason}) Produto ${product.sku || product.id} (Bling #${bid}) atualizado para ${safeQty} un.`);
            }
        }
        return anyOk;
    } catch (e) {
        console.error('[PROPAGATE-STOCK-BLING ERROR]:', e.message);
        return false;
    }
}

// Helper universal para propagar mudanças de estoque para o Bling ERP (Shopee 02 e TikTok Shop)
// REGRA ABSOLUTA: O Mercado Livre é 100% SOMENTE LEITURA — NUNCA enviar PUT para api.mercadolibre.com!
async function propagateStockToAllFronts(product, db, sourceReason = 'SYNC', excludeMlbId = null) {
    try {
        if (!product || is3dPrintedProduct(product)) return;
        const newSt = Math.max(0, parseInt(product.stock) || 0);
        // Propaga exclusivamente para o Bling ERP (que alimenta Shopee 02 e TikTok Shop)
        await syncStockToBling(product, newSt, null, sourceReason);
    } catch (err) {
        console.error('[PROPAGATE-STOCK ERROR]:', err.message);
    }
}

// Endpoint genérico e atômico para mutações do Frontend
app.post('/api/mutate', async (req, res) => {
    await withDbLock(async () => {
        try {
            const { collection, action, payload, id } = req.body;
            const db = await readDb();
            
            if (!db[collection]) {
                db[collection] = [];
            }
            
            if (action === 'add') {
                if (collection === 'expenses' && payload) {
                    const safeExp = {
                        ...payload,
                        id: payload.id || `exp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                        value: parseFloat(payload.value) || 0,
                        accountId: payload.accountId || 'caixa-principal',
                        competency: payload.competency || (payload.dueDate ? String(payload.dueDate).slice(0, 7) : new Date().toISOString().slice(0, 7)),
                        status: payload.status || 'Pendente'
                    };
                    if (!db.expenses.some(e => e.id === safeExp.id)) {
                        db.expenses.push(safeExp);
                    }
                    // Se já foi lançada como Paga, registra automaticamente a saída no Caixa
                    if (safeExp.status === 'Pago' && safeExp.value > 0) {
                        db.transactions = db.transactions || [];
                        const txId = `tx_exp_${safeExp.id}`;
                        if (!db.transactions.some(t => t.id === txId || t.expenseId === safeExp.id)) {
                            db.transactions.unshift({
                                id: txId,
                                expenseId: safeExp.id,
                                date: safeExp.dueDate || new Date().toISOString().slice(0, 10),
                                description: `Despesa: ${safeExp.name || safeExp.description || safeExp.category}`,
                                type: 'OUT',
                                amount: safeExp.value,
                                accountId: safeExp.accountId,
                                category: safeExp.category || 'Despesa Administrativa'
                            });
                        }
                    }
                    await saveDb(db, ['expenses', 'transactions']);
                    return res.json({ success: true, expense: safeExp, expenses: db.expenses, transactions: db.transactions });
                }

                db[collection].push(payload);
                
                // Extra logic for manual sales
                if (collection === 'sales' && payload.status !== 'Cancelado') {
                    const productId = payload.productId;
                    const quantity = payload.quantity || 1;
                    
                    const product = db.products?.find(p => p.id === productId || (p.externalIds && p.externalIds.includes(productId)));
                    if (product) {
                        // Produtos 3D sob encomenda NÃO contabilizam estoque no Hub nem descontam bobinas — apenas registram a venda!
                        if (is3dPrintedProduct(product)) {
                            product.stock = 0;
                        } else if (product.stock !== undefined) {
                            product.stock = Math.max(0, product.stock - quantity);
                            propagateStockToAllFronts(product, db, 'VENDA-MANUAL-HUB').catch(() => {});
                        }
                    }
                }
            } else if (action === 'update') {
                const targetId = id || (payload && payload.id);
                const oldItem = db[collection].find(item => item.id === targetId);
                db[collection] = db[collection].map(item => item.id === targetId ? { ...item, ...payload } : item);
                // Se o estoque de um produto foi alterado manualmente no Hub, propaga apenas para o Bling ERP (ML é 100% somente leitura!)
                if (collection === 'products' && payload && payload.stock !== undefined && (!oldItem || oldItem.stock !== payload.stock)) {
                    const updatedItem = db[collection].find(item => item.id === targetId);
                    if (updatedItem && is3dPrintedProduct(updatedItem)) {
                        updatedItem.stock = 0; // 3D nunca contabiliza estoque no Hub
                    } else if (updatedItem) {
                        const newSt = Math.max(0, parseInt(payload.stock) || 0);
                        updatedItem.stock = newSt;
                        updatedItem.manualStockUpdatedAt = new Date().toISOString();
                        syncStockToBling(updatedItem, newSt, null, 'MANUAL-HUB-EDIT').catch(() => {});
                    }
                }
            } else if (action === 'delete') {
                db[collection] = db[collection].filter(item => item.id !== id);
                if (collection === 'expenses') {
                    db.transactions = (db.transactions || []).filter(t => t.expenseId !== id && t.id !== `tx_exp_${id}`);
                    await saveDb(db, ['expenses', 'transactions']);
                    return res.json({ success: true, expenses: db.expenses, transactions: db.transactions });
                }
            }

            // Exceção de cancelamento de venda (muda status e devolve/retira estoque)
            if (action === 'toggleCancel' && collection === 'sales') {
                db.sales = db.sales.map(s => {
                    if (s.id === id) {
                        const newStatus = s.status === 'Cancelado' ? 'Pago' : 'Cancelado';
                        const product = db.products?.find(p => p.id === s.productId || (p.externalIds && p.externalIds.includes(s.productId)));
                        
                        if (product && !is3dPrintedProduct(product)) {
                            const qty = s.quantity || 1;
                            if (newStatus === 'Cancelado') {
                                // Devolver ao estoque
                                if (product.stock !== undefined) {
                                    product.stock += qty;
                                    propagateStockToAllFronts(product, db, 'CANCELAMENTO-HUB').catch(() => {});
                                }
                            } else {
                                // Retirar do estoque novamente
                                if (product.stock !== undefined) {
                                    product.stock = Math.max(0, product.stock - qty);
                                    propagateStockToAllFronts(product, db, 'REATIVACAO-VENDA-HUB').catch(() => {});
                                }
                            }
                        }
                        return { ...s, status: newStatus };
                    }
                    return s;
                });
            }
            if (action === 'toggleStatus' && collection === 'expenses') {
                let toggledExp = null;
                db.expenses = db.expenses.map(e => {
                    if (e.id === id) {
                        toggledExp = { ...e, status: e.status === 'Pago' ? 'Pendente' : 'Pago' };
                        return toggledExp;
                    }
                    return e;
                });
                db.transactions = db.transactions || [];
                if (toggledExp) {
                    const txId = `tx_exp_${toggledExp.id}`;
                    if (toggledExp.status === 'Pago') {
                        if (!db.transactions.some(t => t.id === txId || t.expenseId === toggledExp.id)) {
                            db.transactions.unshift({
                                id: txId,
                                expenseId: toggledExp.id,
                                date: toggledExp.dueDate || new Date().toISOString().slice(0, 10),
                                description: `Despesa: ${toggledExp.name || toggledExp.description || toggledExp.category}`,
                                type: 'OUT',
                                amount: parseFloat(toggledExp.value) || 0,
                                accountId: toggledExp.accountId || 'caixa-principal',
                                category: toggledExp.category || 'Despesa Administrativa'
                            });
                        }
                    } else {
                        db.transactions = db.transactions.filter(t => t.id !== txId && t.expenseId !== toggledExp.id);
                    }
                }
                await saveDb(db, ['expenses', 'transactions']);
                return res.json({ success: true, expenses: db.expenses, transactions: db.transactions });
            }

            await saveDb(db, [collection, ...(collection === 'sales' ? ['products', 'filaments'] : [])]);
            res.json({ success: true });
        } catch (e) {
            console.error("Erro no /api/mutate:", e);
            res.status(500).json({ error: "Erro interno no servidor" });
        }
    });
});

// Endpoint para ler dados
app.get('/api/data', async (req, res) => {
    try {
        const data = await readDb();
        res.json(data);
    } catch (error) {
        console.error("Erro ao ler banco de dados local:", error);
        res.status(500).json({ error: "Erro ao ler banco de dados" });
    }
});


// Endpoint para salvar dados
app.post('/api/data', async (req, res) => {
    try {
        const newData = req.body;
        const currentData = await readDb();
        
        // Mesclar chaves individuais de credenciais para preservar tokens de acesso confidenciais
        const mergedCredentials = { ...currentData.credentials };
        if (newData.credentials) {
            for (const key of Object.keys(newData.credentials)) {
                const newAcc = newData.credentials[key];
                const currAcc = currentData.credentials[key] || {};
                
                mergedCredentials[key] = {
                    ...currAcc,
                    ...newAcc,
                    accessToken: newAcc.accessToken || currAcc.accessToken,
                    refreshToken: newAcc.refreshToken || currAcc.refreshToken,
                    tokenExpiresAt: newAcc.tokenExpiresAt || currAcc.tokenExpiresAt,
                    userId: newAcc.userId || currAcc.userId,
                    status: newAcc.accessToken || currAcc.accessToken || currAcc.accessToken ? 'Autorizado' : (newAcc.status || currAcc.status || 'Não Sincronizado')
                };
            }
        }

        // Mescla segura de vendas (evita apagar vendas que o Auto-Sync inseriu enquanto o usuário estava editando a tela)
        const mergedSales = [];
        const incomingSalesMap = new Map((newData.sales || []).map(s => [s.id, s]));
        
        if (currentData.sales) {
            for (const s of currentData.sales) {
                if (incomingSalesMap.has(s.id)) {
                    const inc = incomingSalesMap.get(s.id);
                    // Preserva campos financeiros autoritativos sincronizados pelo Bling (impede que aba antiga sobrescreva totalProdutos/taxas reais!)
                    const merged = { ...inc };
                    if (s.tiktokTotalProdutosSynced) {
                        merged.grossValue = s.grossValue;
                        merged.customerPaidValue = s.customerPaidValue;
                        merged.discount = s.discount;
                        merged.blingFee = s.blingFee;
                        merged.tiktokTotalProdutosSynced = true;
                    }
                    if (s.blingFeeSynced) {
                        if (s.blingFee !== undefined) merged.blingFee = s.blingFee;
                        if (s.blingShipping !== undefined) merged.blingShipping = s.blingShipping;
                        if (s.blingDueDate) merged.blingDueDate = s.blingDueDate;
                        merged.blingFeeSynced = true;
                    }
                    if (s.netReceived !== undefined && inc.netReceived === undefined) {
                        merged.netReceived = s.netReceived;
                    }
                    if (s.blingOrderId) merged.blingOrderId = s.blingOrderId;
                    if (s.blingNumero) merged.blingNumero = s.blingNumero;
                    mergedSales.push(merged);
                    incomingSalesMap.delete(s.id);
                } else {
                    mergedSales.push(s); // Venda foi adicionada pelo servidor, manter!
                }
            }
        }
        for (const [id, s] of incomingSalesMap.entries()) {
            mergedSales.push(s); // Novas vendas manuais
        }
        mergedSales.sort((a, b) => new Date(b.date) - new Date(a.date));
        // Preservar a lista unificada de produtos e o saldo de estoque (stock) do servidor (evita reinserir anúncios gêmeos já unificados)
        const incomingProductsById = new Map((newData.products || []).map(p => [p.id, p]));
        let mergedProducts = (currentData.products || []).map(cp => {
            const inc = incomingProductsById.get(cp.id);
            if (!inc) return cp;
            return {
                ...cp,
                ...inc,
                stock: cp.stock !== undefined ? cp.stock : inc.stock,
                blingId: cp.blingId || inc.blingId,
                blingIds: Array.from(new Set([...(cp.blingIds || []), ...(inc.blingIds || [])].map(Number).filter(n => Number.isFinite(n) && n > 0))),
                manualStockUpdatedAt: cp.manualStockUpdatedAt || inc.manualStockUpdatedAt,
                externalIds: Array.from(new Set([...(cp.externalIds || []), ...(inc.externalIds || [])]))
            };
        });
        
        const mergedFilaments = (newData.filaments && newData.filaments.length > 0) ? newData.filaments : currentData.filaments;
        const mergedSuppliers = (newData.suppliers && newData.suppliers.length > 0) ? newData.suppliers : currentData.suppliers;
        // Mescla segura de despesas: preserva sempre as despesas do servidor (evita race condition com /api/mutate e auto-refresh)
        const mergedExpensesMap = new Map((currentData.expenses || []).map(e => [e.id, e]));
        for (const incExp of (newData.expenses || [])) {
            if (incExp && incExp.id && !mergedExpensesMap.has(incExp.id)) {
                mergedExpensesMap.set(incExp.id, incExp);
            }
        }
        const mergedExpenses = Array.from(mergedExpensesMap.values());

        // Validar bloqueio de fechamento mensal
        const closedMonths = (currentData.monthlyClosings || []).map(c => c.month);
        
        if (closedMonths.length > 0) {
            // Validar vendas
            if (newData.sales) {
                // 1. Verificar se alguma venda de mês fechado foi deletada
                const currentClosedSales = currentData.sales.filter(s => closedMonths.includes(s.date.substring(0, 7)));
                for (const sale of currentClosedSales) {
                    const exists = mergedSales.find(s => s.id === sale.id);
                    if (!exists) {
                        return res.status(400).json({ error: `Operação inválida: A venda #${sale.id} pertence a um mês já fechado (${sale.date.substring(0, 7)}) e não pode ser excluída.` });
                    }
                }
                // 2. Verificar se alguma venda de mês fechado foi alterada ou criada retroativamente
                for (const sale of mergedSales) {
                    const saleMonth = sale.date.substring(0, 7);
                    if (closedMonths.includes(saleMonth)) {
                        const original = currentData.sales.find(s => s.id === sale.id);
                        if (!original) {
                            return res.status(400).json({ error: `Operação inválida: Não é permitido criar vendas retroativas para o mês fechado ${saleMonth}.` });
                        }
                        // Verificar se houve alteração nos campos críticos
                        if (original.grossValue !== sale.grossValue || 
                            original.quantity !== sale.quantity || 
                            original.productId !== sale.productId || 
                            original.shipping !== sale.shipping ||
                            original.status !== sale.status) {
                            return res.status(400).json({ error: `Operação inválida: A venda #${sale.id} pertence a um mês fechado (${saleMonth}) e não pode ser modificada.` });
                        }
                    }
                }
            }

            // Validar despesas
            if (newData.expenses) {
                // 1. Verificar se alguma despesa de mês fechado foi deletada
                const currentClosedExpenses = currentData.expenses.filter(e => closedMonths.includes(e.competency));
                for (const exp of currentClosedExpenses) {
                    const exists = mergedExpenses.find(e => e.id === exp.id);
                    if (!exists) {
                        return res.status(400).json({ error: `Operação inválida: A despesa #${exp.id} pertence a um mês já fechado (${exp.competency}) e não pode ser excluída.` });
                    }
                }
                // 2. Verificar se alguma despesa de mês fechado foi alterada ou criada retroativamente
                for (const exp of mergedExpenses) {
                    const expMonth = exp.competency;
                    if (closedMonths.includes(expMonth)) {
                        const original = currentData.expenses.find(e => e.id === exp.id);
                        if (!original) {
                            return res.status(400).json({ error: `Operação inválida: Não é permitido criar despesas retroativas para o mês fechado ${expMonth}.` });
                        }
                        // Verificar se houve alteração crítica
                        if (original.value !== exp.value || 
                            original.status !== exp.status || 
                            original.name !== exp.name) {
                            return res.status(400).json({ error: `Operação inválida: A despesa #${exp.id} pertence a um mês fechado (${expMonth}) e não pode ser modificada.` });
                        }
                    }
                }
            }
        }


        const mergedData = {
            ...currentData,
            ...newData,
            sales: mergedSales,
            products: mergedProducts,
            filaments: mergedFilaments,
            suppliers: mergedSuppliers,
            expenses: mergedExpenses,
            credentials: mergedCredentials,
            users: newData.users || currentData.users,
            integrationLogs: currentData.integrationLogs || [], // Logs são gerenciados apenas pelo servidor
            transactions: currentData.transactions || [] // Transações mantidas do servidor
        };
        
        await saveDb(mergedData);
        res.json({ success: true, message: "Dados persistidos no banco de dados local com sucesso!" });
    } catch (error) {
        console.error("Erro ao salvar banco de dados local:", error);
        res.status(500).json({ error: "Erro ao salvar banco de dados" });
    }
});

// Helper para renovar o Access Token do Mercado Livre
async function getValidAccessToken(accountKey, db) {
    const creds = db.credentials[accountKey];
    if (!creds || !creds.accessToken || !creds.refreshToken) {
        return null;
    }
    
    // Se expirar em menos de 5 minutos, atualiza
    if (creds.tokenExpiresAt && Date.now() < creds.tokenExpiresAt - 300000) {
        return creds.accessToken;
    }
    
    console.log(`[ML] Atualizando token expirado para a conta ${accountKey}...`);
    try {
        const tokenUrl = 'https://api.mercadolibre.com/oauth/token';
        const params = new URLSearchParams();
        params.append('grant_type', 'refresh_token');
        params.append('client_id', creds.clientId);
        params.append('client_secret', creds.clientSecret);
        params.append('refresh_token', creds.refreshToken);
        
        const response = await fetch(tokenUrl, {
            method: 'POST',
            headers: {
                'Accept': 'application/json',
                'Content-Type': 'application/x-www-form-urlencoded'
            },
            body: params.toString()
        });
        
        if (response.ok) {
            const tokenData = await response.json();
            creds.accessToken = tokenData.access_token;
            creds.refreshToken = tokenData.refresh_token;
            creds.tokenExpiresAt = Date.now() + (tokenData.expires_in * 1000);
            creds.status = 'Autorizado';
            await saveDb(db);
            return creds.accessToken;
        } else {
            const errText = await response.text();
            console.error(`[ML] Erro ao atualizar token da conta ${accountKey}:`, errText);
            creds.status = 'Erro de Autenticação';
            await saveDb(db);
            return null;
        }
    } catch (error) {
        console.error(`[ML] Falha de conexão ao atualizar token da conta ${accountKey}:`, error);
        return null;
    }
}

// Endpoint Webhook Genérico/Simulado para Mercado Livre e Shopee (atualizado para dados reais do ML)
app.post('/api/webhooks/:provider', async (req, res) => {
    const { provider } = req.params;
    const payload = req.body;
    
    console.log(`[WEBHOOK] Notificação recebida de ${provider}:`, payload);
    
    // Se for notificação do Mercado Livre de outros tópicos, ignoramos (agora suporta items)
    if (provider === 'mercadolivre' && payload.topic && !['orders', 'created_orders', 'items'].includes(payload.topic)) {
        console.log(`[WEBHOOK] Ignorando notificação do tópico "${payload.topic}" do Mercado Livre (não suportado).`);
        return res.json({ success: true, message: `Tópico "${payload.topic}" ignorado.` });
    }

    // Identificação precoce do ID para a trava de concorrência
    let orderIdCandidate = null;
    if (provider === 'mercadolivre') {
        if (payload.resource && (payload.topic === 'orders' || payload.topic === 'items')) {
            orderIdCandidate = payload.resource.split('/').pop();
        } else {
            orderIdCandidate = payload.order_id || payload.order_sn || null;
        }
    } else if (provider === 'site') {
        orderIdCandidate = payload.name || (payload.id ? String(payload.id) : null);
    } else {
        orderIdCandidate = payload.order_id || payload.order_sn || null;
    }

    // Trava de Concorrência
    if (orderIdCandidate) {
        if (activeLocks.has(orderIdCandidate)) {
            console.log(`[WEBHOOK] Evitando processamento duplicado concorrente para o pedido #${orderIdCandidate}`);
            return res.json({ success: true, message: `Pedido #${orderIdCandidate} já está sendo processado.` });
        }
        activeLocks.add(orderIdCandidate);
    }

    try {
        const db = await readDb();
        const todayStr = new Date().toISOString().split('T')[0];

        // Processamento específico para atualização de Anúncios/Estoque do ML
        if (provider === 'mercadolivre' && payload.resource && payload.topic === 'items') {
            const mlbId = payload.resource.split('/').pop();
            const mlUserId = String(payload.user_id);
            
            // Identifica qual conta do ML
            let accountKey = 'mercadolivre';
            if (db.credentials.mercadolivre2 && String(db.credentials.mercadolivre2.userId) === mlUserId) {
                accountKey = 'mercadolivre2';
            }
            
            const accessToken = await getValidAccessToken(accountKey, db);
            if (!accessToken) {
                console.log(`[WEBHOOK-ITEMS] Ignorando ${mlbId}: Token inválido.`);
                return res.json({ success: true, message: 'Token de acesso inválido/não configurado.' });
            }

            // Buscar dados do item na API (Não bloqueia por PolicyAgent, pois é 1 item específico)
            const itemRes = await fetch(`https://api.mercadolibre.com/items/${mlbId}?attributes=id,title,price,available_quantity,pictures,seller_custom_field,status,sub_status,last_updated`, {
                headers: { 'Authorization': `Bearer ${accessToken}` }
            });

            if (!itemRes.ok) {
                console.error(`[WEBHOOK-ITEMS] Erro ao buscar item ${mlbId}:`, await itemRes.text());
                return res.status(500).json({ error: 'Falha ao consultar API do ML para este item.' });
            }

            const itemData = await itemRes.json();
            const localProductIndex = db.products.findIndex(p => p.id === mlbId || p.sku === mlbId || (p.externalIds && p.externalIds.includes(mlbId)));
            let logMsg = '';

            if (localProductIndex >= 0) {
                const existingProduct = db.products[localProductIndex];
                
                // Regra: Atualiza estoque via ML apenas para filamentos reais (nunca 3D e nunca via anúncio encerrado/inativo)
                if (!is3dPrintedProduct(existingProduct) && isRealFilamentName(existingProduct.name)) {
                    const itemStatus = String(itemData.status || '').toLowerCase();
                    if (itemStatus === 'closed' || itemStatus === 'inactive' || itemStatus === 'under_review') {
                        logMsg = `[WEBHOOK] Ignorando item ${mlbId} (${itemStatus}) para "${existingProduct.name}" — anúncio inativo/encerrado não sobrescreve estoque.`;
                    } else {
                        // Anúncio PAUSADO no ML nunca ressuscita estoque no Hub/Bling (trata como 0, exceto se houver irmão active ou edição manual mais recente)
                        let effectiveQty = itemStatus === 'paused' ? 0 : (parseInt(itemData.available_quantity) || 0);
                        let skipStockUpdate = false;

                        // Proteção contra anúncio gêmeo pausado/zerado sobrescrever irmão ativo no ML
                        if (effectiveQty === 0) {
                            const siblingIds = Array.from(new Set([existingProduct.id, existingProduct.sku, ...(existingProduct.externalIds || [])]
                                .filter(id => String(id || '').startsWith('MLB') && id !== mlbId)));
                            for (const sibId of siblingIds) {
                                try {
                                    const sibRes = await fetch(`https://api.mercadolibre.com/items/${sibId}?attributes=id,status,available_quantity`, {
                                        headers: { 'Authorization': `Bearer ${accessToken}` }
                                    });
                                    if (sibRes.ok) {
                                        const sib = await sibRes.json();
                                        if (sib.status === 'active' && (parseInt(sib.available_quantity) || 0) > 0) {
                                            effectiveQty = parseInt(sib.available_quantity) || 0;
                                            logMsg = `[WEBHOOK] Item ${mlbId} veio com 0, mas irmão ativo ${sibId} tem ${effectiveQty} un — preservando estoque de "${existingProduct.name}".`;
                                            break;
                                        }
                                    }
                                } catch {}
                            }
                            // Proteção contra reposição manual mais recente no Hub
                            const mlUpdMs = Date.parse(itemData.last_updated || '') || 0;
                            const manMs = Date.parse(existingProduct.manualStockUpdatedAt || '') || 0;
                            if (effectiveQty === 0 && manMs > 0 && manMs > mlUpdMs && (Number(existingProduct.stock) || 0) > 0) {
                                skipStockUpdate = true;
                                logMsg = `[WEBHOOK] Ignorando zeramento de ${mlbId} para "${existingProduct.name}" — reposição manual recente (${existingProduct.stock} un) preservada.`;
                            }
                        }

                        if (!skipStockUpdate) {
                            const oldStock = existingProduct.stock || 0;
                            existingProduct.stock = effectiveQty;
                            if (itemStatus === 'active' && itemData.price) existingProduct.price = itemData.price;
                            
                            if (oldStock !== effectiveQty) {
                                logMsg = logMsg || `[WEBHOOK] Estoque do produto final "${itemData.title}" atualizado via ML: de ${oldStock} para ${effectiveQty}.`;
                                propagateStockToAllFronts(existingProduct, db, 'WEBHOOK-ML-ITEM', mlbId).catch(() => {});
                            } else {
                                logMsg = logMsg || `[WEBHOOK] Produto final "${itemData.title}" verificado (Sem mudança de estoque: ${effectiveQty} un).`;
                            }
                        }
                    }
                } else {
                    logMsg = `[WEBHOOK] Ignorando atualização de estoque para o produto impresso 3D/não-filamento "${existingProduct.name}" (ML: ${mlbId}).`;
                }
            } else {
                // Cria novo produto final (resale)
                const sku = itemData.seller_custom_field || '';
                const imageUrl = (itemData.pictures && itemData.pictures.length > 0) ? itemData.pictures[0].secure_url : '';
                
                db.products.push({
                    id: mlbId,
                    name: itemData.title,
                    type: 'resale',
                    stock: itemData.available_quantity,
                    price: itemData.price,
                    acquisitionCost: 0,
                    imageUrl,
                    externalIds: [mlbId],
                    sku
                });
                logMsg = `[WEBHOOK] Novo anúncio detectado no ML e cadastrado automaticamente como Produto Final: "${itemData.title}" com estoque ${itemData.available_quantity}.`;
            }

            // Registra no log do sistema
            db.integrationLogs = db.integrationLogs || [];
            db.integrationLogs.push({
                id: `log_webhook_item_${Date.now()}`,
                timestamp: new Date().toLocaleTimeString('pt-BR'),
                type: 'info',
                message: logMsg
            });

            await saveDb(db);
            console.log(logMsg);
            
            return res.json({ success: true, message: 'Item processado com sucesso.' });
        }
        
        let orderId;
        let channelId;
        let productId;
        let productName;
        let quantity;
        let grossValue;
        let shipping;
        let buyer;
        let isRealMLOrder = false;
        let saleDate = new Date().toISOString();

        // Trata webhook oficial do Mercado Livre
        if (provider === 'mercadolivre' && payload.resource && payload.topic === 'orders') {
            isRealMLOrder = true;
            const resourceId = payload.resource.split('/').pop();
            const mlUserId = String(payload.user_id);
            
            // Identifica qual conta do Mercado Livre disparou
            let accountKey = 'mercadolivre';
            channelId = 'ml1'; // Printou Hub Premium
            
            if (db.credentials.mercadolivre2 && String(db.credentials.mercadolivre2.userId) === mlUserId) {
                accountKey = 'mercadolivre2';
                channelId = 'ml2'; // Alucar Premium
            } else if (db.credentials.mercadolivre && String(db.credentials.mercadolivre.userId) === mlUserId) {
                accountKey = 'mercadolivre';
                channelId = 'ml1';
            }
            
            const accessToken = await getValidAccessToken(accountKey, db);
            if (!accessToken) {
                throw new Error(`Não foi possível obter Token de Acesso válido para a conta ${accountKey}.`);
            }
            
            // Busca detalhes da venda na API do Mercado Livre
            const orderRes = await fetch(`https://api.mercadolibre.com/orders/${resourceId}`, {
                headers: { 'Authorization': `Bearer ${accessToken}` }
            });
            
            if (!orderRes.ok) {
                const errText = await orderRes.text();
                throw new Error(`Erro ao buscar pedido ${resourceId} na API do ML: ${errText}`);
            }
            
            const orderData = await orderRes.json();
            saleDate = orderData.date_closed || orderData.date_created || saleDate;
            orderId = String(orderData.id);
            const mlPackId = orderData.pack_id ? String(orderData.pack_id) : null;
            buyer = `${orderData.buyer.first_name || ''} ${orderData.buyer.last_name || ''}`.trim() || orderData.buyer.nickname || 'Comprador ML';
            grossValue = orderData.total_amount;
            
            // Busca custos de frete se houver
            shipping = 0.0;
            if (orderData.shipping && orderData.shipping.id) {
                try {
                    const shipRes = await fetch(`https://api.mercadolibre.com/shipments/${orderData.shipping.id}`, {
                        headers: { 'Authorization': `Bearer ${accessToken}` }
                    });
                    if (shipRes.ok) {
                        const shipData = await shipRes.json();
                        // Se o frete foi grátis para o comprador (custo 0), o custo cobrado do vendedor fica em base_cost ou cost
                        if (orderData.shipping.free_shipping || (shipData.shipping_option && shipData.shipping_option.cost === 0)) {
                            shipping = parseFloat(shipData.list_cost) || parseFloat(shipData.cost) || 0.0;
                        } else if (shipData.shipping_option && shipData.shipping_option.cost !== undefined) {
                            shipping = parseFloat(shipData.shipping_option.cost);
                        }
                    }
                } catch (shipErr) {
                    console.warn("Não foi possível buscar custos de envio detalhados:", shipErr);
                }
            }

            // Fallback para regras do canal cadastradas se o frete for importado como zero
            if (shipping === 0 && channelId !== 'direta') {
                const chan = db.channels.find(c => c.id === channelId);
                if (chan) {
                    if (chan.hasFreeShippingThreshold) {
                        if (grossValue >= chan.freeShippingThreshold) {
                            shipping = chan.defaultSellerShippingCost || 0.0;
                        } else {
                            shipping = chan.defaultBelowThresholdShippingCost || 0.0;
                        }
                    } else {
                        shipping = chan.defaultSellerShippingCost || 0.0;
                    }
                }
            }
            
            const firstItem = orderData.order_items[0];
            if (firstItem) {
                productId = firstItem.item.id;
                productName = firstItem.item.title;
                quantity = firstItem.quantity;
            } else {
                productId = 'p1';
                productName = 'Produto Mercado Livre';
                quantity = 1;
            }
        } else if (provider === 'site') {
            // Webhook do site próprio (Shopify)
            // Se for Shopify, o ID vem em payload.name (ex: "#1001") ou payload.id
            orderId = payload.name || (payload.id ? String(payload.id) : `shop_${Date.now().toString().slice(-4)}`);
            channelId = 'site';
            
            const firstItem = payload.line_items && payload.line_items[0];
            if (firstItem) {
                productId = String(firstItem.variant_id || firstItem.product_id || 'p3');
                productName = firstItem.name || firstItem.title || 'Produto Site';
                quantity = parseInt(firstItem.quantity) || 1;
            } else {
                productId = payload.productId || 'p3';
                productName = payload.productName || 'Produto Shopify';
                quantity = parseInt(payload.quantity) || 1;
            }
            
            grossValue = parseFloat(payload.total_price) || parseFloat(payload.grossValue) || 49.90;
            shipping = payload.shipping_lines && payload.shipping_lines[0] ? parseFloat(payload.shipping_lines[0].price) : (parseFloat(payload.shipping) || 0.0);
            
            if (payload.customer) {
                buyer = `${payload.customer.first_name || ''} ${payload.customer.last_name || ''}`.trim() || 'Cliente Shopify';
            } else {
                buyer = payload.buyer || 'Cliente Shopify';
            }
            saleDate = payload.created_at || saleDate;
        } else {
            // Lógica de simulação antiga/Shopee
            orderId = payload.order_id || payload.order_sn || `int_${Date.now().toString().slice(-4)}`;
            channelId = payload.channelId || (provider === 'mercadolivre' ? 'ml2' : provider === 'shopee' ? 'shopee' : 'site');
            productId = payload.productId || 'p1';
            productName = payload.productName || `Produto Simulado ${productId}`;
            quantity = parseInt(payload.quantity) || 1;
            grossValue = parseFloat(payload.grossValue) || 49.90;
            shipping = parseFloat(payload.shipping) || 0.0;
            buyer = payload.buyer || 'Cliente Integrado';
            saleDate = payload.date || saleDate;
        }
        
        // Evita duplicar venda (checa por ID, externalId, blingOrderId ou packId)
        const saleExists = db.sales.find(s => 
            s.id === orderId || 
            s.externalId === orderId || 
            s.blingOrderId === orderId ||
            (typeof mlPackId !== 'undefined' && mlPackId && (s.packId === mlPackId || s.externalId === mlPackId))
        );
        if (saleExists) {
            // Atualiza a data com hora se a venda antiga só tinha o dia YYYY-MM-DD
            if (saleExists.date && saleExists.date.length <= 10 && saleDate && saleDate.length > 10) {
                saleExists.date = saleDate;
                await saveDb(db);
                return res.json({ success: true, message: `Pedido #${orderId} atualizado com data e hora detalhadas.` });
            }
            return res.json({ success: true, message: `Pedido #${orderId} já processado anteriormente.` });
        }

        // Adiciona log de recebimento
        const logEntry = {
            id: `log_${Date.now()}_${Math.random().toString().slice(-3)}`,
            timestamp: new Date().toLocaleTimeString('pt-BR'),
            type: 'info',
            message: `⚡ Webhook [${provider.toUpperCase()}] recebido. Pedido #${orderId} de ${buyer}.`
        };
        
        // Busca produto correspondente no estoque para baixa (incluindo SKU e externalIds gêmeos)
        let product = db.products.find(p =>
            p.id === productId ||
            p.sku === productId ||
            (p.externalIds && p.externalIds.includes(productId)) ||
            (p.name && p.name.toLowerCase() === productName.toLowerCase())
        );
        let deductionLogs = [];
        
        if (product) {
            logEntry.message += ` Processando produto: "${product.name}".`;
            
            // Produtos 3D sob encomenda NÃO contabilizam estoque no Hub — somente a venda!
            if (is3dPrintedProduct(product)) {
                product.stock = 0;
                deductionLogs.push(`🖨️ Produto 3D sob encomenda: venda contabilizada sem baixa de estoque físico.`);
                if (product.alwaysInStock3d && product.blingId && !isRealFilamentName(product.name)) {
                    syncStockToBling(product, THREED_ALWAYS_IN_STOCK_QTY, null, `WEBHOOK-3D-REFILL-${provider.toUpperCase()}`).catch(() => {});
                }
            } else {
                // Baixa de estoque físico para produtos de revenda/filamentos
                if (product.stock !== undefined) {
                    const oldStock = product.stock;
                    product.stock = Math.max(0, product.stock - quantity);
                    if (oldStock !== product.stock) {
                        deductionLogs.push(`📦 Estoque atualizado: -${quantity} un de "${product.name}" (Restam ${product.stock} un).`);
                        propagateStockToAllFronts(product, db, `WEBHOOK-ORDER-${provider.toUpperCase()}`).catch(() => {});
                    }
                }
                if (product.type === 'resale') {
                    deductionLogs.push(`📦 Produto de revenda. Processamento automático de baixa de unidades realizado.`);
                }
            }
        } else {
            // Importar provisoriamente se não existir no catálogo
            const guessedType = isRealFilamentName(productName) || /placa\s+base|hotend|\bbico\b|pei\b/i.test(productName) ? 'resale' : '3d';
            product = {
                id: productId,
                name: productName,
                type: guessedType,
                stock: 0,
                weight: guessedType === '3d' ? 100 : 0,
                printTime: guessedType === '3d' ? 5.0 : 0,
                filamentCost: 95.00,
                machineHourCost: 2.00,
                finishingCost: 2.00,
                packagingCost: 2.50,
                failRate: 10,
                acquisitionCost: guessedType === 'resale' ? grossValue * 0.5 : 0,
                isPendingConfig: true
            };
            db.products.push(product);
            deductionLogs.push(`🆕 Produto desconhecido "${product.name}" importado automaticamente.`);
        }
        
        // Registrar a venda no caixa
        const newSale = {
            id: orderId,
            packId: typeof mlPackId !== 'undefined' ? mlPackId : undefined,
            date: saleDate,
            channelId,
            productId: product.id,
            quantity,
            grossValue,
            shipping,
            status: 'Pago'
        };
        db.sales.unshift(newSale); // Mais novo primeiro
        
        // Escreve os logs finais
        db.integrationLogs = db.integrationLogs || [];
        db.integrationLogs.push({
            id: `${logEntry.id}_main`,
            timestamp: logEntry.timestamp,
            type: 'success',
            message: logEntry.message
        });
        
        deductionLogs.forEach(msg => {
            db.integrationLogs.push({
                id: `${logEntry.id}_deduction_${Math.random()}`,
                timestamp: new Date().toLocaleTimeString('pt-BR'),
                type: msg.includes('⚠️') ? 'warning' : 'info',
                message: msg
            });
        });
        
        // Limita a quantidade de logs exibidos para evitar vazamento de memória
        if (db.integrationLogs.length > 50) {
            db.integrationLogs = db.integrationLogs.slice(-50);
        }
        
        await saveDb(db);
        
        res.json({
            success: true,
            message: `Pedido #${orderId} processado com sucesso!`,
            details: {
                orderId,
                saleAdded: newSale,
                logs: [logEntry.message, ...deductionLogs]
            }
        });
    } catch (e) {
        console.error("Erro ao processar webhook:", e);
        res.status(500).json({ error: `Erro ao processar webhook: ${e.message}` });
    } finally {
        if (orderIdCandidate) {
            activeLocks.delete(orderIdCandidate);
        }
    }
});

// Endpoint para limpar os logs de integração
app.post('/api/integration/logs/clear', async (req, res) => {
    try {
        const db = await readDb();
        db.integrationLogs = [];
        await saveDb(db);
        res.json({ success: true, message: "Logs limpos com sucesso!" });
    } catch (e) {
        res.status(500).json({ error: "Erro ao limpar logs" });
    }
});

// =====================================================
// ENDPOINTS DO AGENTE COMERCIAL FACEBOOK & SHOPIFY
// =====================================================

// Obter configurações do Facebook
app.get('/api/facebook/config', async (req, res) => {
    try {
        const db = await readDb();
        res.json(db.credentials.facebook || {});
    } catch (e) {
        res.status(500).json({ error: "Erro ao ler configurações do Facebook" });
    }
});

  // Salvar credenciais do Mercado Livre antes do redirecionamento
  app.post('/api/settings/mercadolivre', async (req, res) => {
      try {
          const { accountKey, clientId, clientSecret } = req.body;
          const db = await readDb();
          if (!db.credentials) db.credentials = {};
          if (!db.credentials[accountKey]) db.credentials[accountKey] = {};
          
          db.credentials[accountKey].clientId = clientId;
          db.credentials[accountKey].clientSecret = clientSecret;
          
          await saveDb(db);
          res.json({ success: true });
      } catch (e) {
          console.error(e);
          res.status(500).json({ error: "Erro ao salvar credenciais" });
      }
  });

// Salvar configurações do Facebook
app.post('/api/facebook/config', async (req, res) => {
    try {
        const db = await readDb();
        db.credentials.facebook = {
            ...db.credentials.facebook,
            ...req.body,
            status: req.body.accessToken ? 'Sincronizado' : 'Não Sincronizado'
        };
        await saveDb(db);
        res.json({ success: true, message: "Configurações salvas com sucesso!", config: db.credentials.facebook });
    } catch (e) {
        res.status(500).json({ error: "Erro ao salvar configurações do Facebook" });
    }
});

// Listar produtos do Shopify sincronizados
app.get('/api/facebook/products', async (req, res) => {
    try {
        const db = await readDb();
        res.json(db.shopifyProducts || []);
    } catch (e) {
        res.status(500).json({ error: "Erro ao listar produtos do Shopify" });
    }
});

// Sincronizar produtos da loja Shopify
app.post('/api/facebook/sync-shopify', async (req, res) => {
    try {
        const db = await readDb();
        const siteCreds = db.credentials.site;
        
        if (!siteCreds || !siteCreds.apiSecret) {
            return res.status(400).json({ error: "Token de acesso do Shopify (Site) não configurado nas Integrações." });
        }

        const shopifyToken = siteCreds.apiSecret;
        // Sempre usa o domínio myshopify correto
        const shopUrl = `https://printoustudio3d.myshopify.com/admin/api/2024-01/products.json?limit=50`;

        console.log(`[SHOPIFY-SYNC] Buscando produtos em printoustudio3d.myshopify.com...`);
        
        const response = await fetch(shopUrl, {
            headers: {
                'X-Shopify-Access-Token': shopifyToken,
                'User-Agent': 'PrintouSalesHub (contato@printou.com)',
                'Accept': 'application/json'
            }
        });

        if (!response.ok) {
            const errText = await response.text();
            throw new Error(`Erro na API do Shopify (Status ${response.status}): ${errText}`);
        }

        const data = await response.json();
        db.shopifyProducts = db.shopifyProducts || [];
        
        let newCount = 0;
        let updatedCount = 0;

        if (data.products) {
            data.products.forEach(p => {
                const price = parseFloat(p.variants?.[0]?.price) || 0.0;
                const imageUrl = p.images?.[0]?.src || '';
                const inventory = parseInt(p.variants?.[0]?.inventory_quantity) || 0;
                const externalId = `shopify_${p.id}`;

                const existingIndex = db.shopifyProducts.findIndex(sp => sp.id === externalId);
                
                if (existingIndex >= 0) {
                    // Atualiza
                    db.shopifyProducts[existingIndex] = {
                        ...db.shopifyProducts[existingIndex],
                        title: p.title,
                        description: p.body_html || '',
                        price,
                        imageUrl,
                        inventoryQuantity: inventory,
                        handle: p.handle
                    };
                    updatedCount++;
                } else {
                    // Insere novo
                    db.shopifyProducts.push({
                        id: externalId,
                        title: p.title,
                        description: p.body_html || '',
                        price,
                        imageUrl,
                        inventoryQuantity: inventory,
                        handle: p.handle,
                        facebookPublished: false,
                        facebookId: ''
                    });
                    newCount++;
                }
            });
        }

        // Registra log de integração
        db.integrationLogs = db.integrationLogs || [];
        db.integrationLogs.push({
            id: `log_shopify_sync_${Date.now()}`,
            timestamp: new Date().toLocaleTimeString('pt-BR'),
            type: 'success',
            message: `🛒 [SHOPIFY] Catálogo sincronizado: ${newCount} novos produtos importados, ${updatedCount} atualizados.`
        });

        await saveDb(db);
        res.json({ success: true, message: "Sincronização concluída!", imported: newCount, updated: updatedCount });
    } catch (err) {
        console.error("[SHOPIFY-SYNC] Falha ao sincronizar:", err);
        res.status(500).json({ error: `Erro na sincronização: ${err.message}` });
    }
});

// Salvar produtos sincronizados diretamente pelo navegador (Fallback Sem Chaves)
app.post('/api/facebook/save-shopify-products', async (req, res) => {
    try {
        const { products } = req.body;
        if (!products || !Array.isArray(products)) {
            return res.status(400).json({ error: "Lista de produtos inválida." });
        }

        const db = await readDb();
        db.shopifyProducts = db.shopifyProducts || [];

        let newCount = 0;
        let updatedCount = 0;

        products.forEach(p => {
            const price = parseFloat(p.variants?.[0]?.price) || 0.0;
            const imageUrl = p.images?.[0]?.src || p.image?.src || '';
            const inventory = parseInt(p.variants?.[0]?.inventory_quantity) || 10; // Fallback se não exposto publicamente
            const externalId = `shopify_${p.id}`;

            const existingIndex = db.shopifyProducts.findIndex(sp => sp.id === externalId);

            if (existingIndex >= 0) {
                db.shopifyProducts[existingIndex] = {
                    ...db.shopifyProducts[existingIndex],
                    title: p.title,
                    description: p.body_html || '',
                    price,
                    imageUrl,
                    inventoryQuantity: inventory,
                    handle: p.handle
                };
                updatedCount++;
            } else {
                db.shopifyProducts.push({
                    id: externalId,
                    title: p.title,
                    description: p.body_html || '',
                    price,
                    imageUrl,
                    inventoryQuantity: inventory,
                    handle: p.handle,
                    facebookPublished: false,
                    facebookId: ''
                });
                newCount++;
            }
        });

        // Registrar log de integração
        db.integrationLogs = db.integrationLogs || [];
        db.integrationLogs.push({
            id: `log_shopify_sync_browser_${Date.now()}`,
            timestamp: new Date().toLocaleTimeString('pt-BR'),
            type: 'success',
            message: `🛒 [SHOPIFY-NAVEGADOR] Sincronização direta concluída: ${newCount} novos produtos importados, ${updatedCount} atualizados.`
        });

        await saveDb(db);
        res.json({ success: true, message: "Sincronização via navegador salva com sucesso!", imported: newCount, updated: updatedCount });
    } catch (e) {
        console.error("[FB-SYNC-BROWSER] Erro ao salvar produtos do site:", e);
        res.status(500).json({ error: `Erro ao salvar produtos do site: ${e.message}` });
    }
});

// Excluir um produto do catálogo local
app.delete('/api/facebook/products/:id', async (req, res) => {
    const { id } = req.params;
    try {
        const db = await readDb();
        const initialLength = (db.shopifyProducts || []).length;
        db.shopifyProducts = (db.shopifyProducts || []).filter(p => p.id !== id);
        
        if (db.shopifyProducts.length === initialLength) {
            return res.status(404).json({ error: "Produto não encontrado." });
        }
        
        await saveDb(db);
        res.json({ success: true, message: "Produto removido com sucesso!" });
    } catch (e) {
        console.error("[FB-DELETE-PRODUCT] Erro ao deletar:", e);
        res.status(500).json({ error: `Erro ao deletar produto: ${e.message}` });
    }
});

// Endpoint do Feed de Catálogo do Facebook (CSV para Sincronização sem Token)
app.get('/api/facebook/catalog.csv', async (req, res) => {
    try {
        const db = await readDb();
        const products = db.shopifyProducts || [];
        
        let csv = 'id,title,description,availability,condition,price,link,image_link,brand\n';
        
        products.forEach(p => {
            const id = p.id;
            // Limpa quebras de linha e aspas no título
            const title = `"${p.title.replace(/"/g, '""').replace(/\r?\n|\r/g, ' ')}"`;
            // Remove tags HTML e formata a descrição
            const cleanDesc = p.description ? p.description.replace(/<[^>]*>/g, '').replace(/\r?\n|\r/g, ' ') : 'Sem descrição';
            const description = `"${cleanDesc.replace(/"/g, '""').substring(0, 1000)}"`;
            const availability = p.inventoryQuantity > 0 ? 'in stock' : 'out of stock';
            const condition = 'new';
            const price = `${Number(p.price).toFixed(2)} BRL`;
            const link = `https://printoustudio3d.com/products/${p.handle || ''}`;
            const image_link = p.imageUrl || 'https://printoustudio3d.com/assets/no-image.png';
            const brand = 'PrintouStudio3D';
            
            csv += `${id},${title},${description},${availability},${condition},${price},${link},${image_link},${brand}\n`;
        });
        
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename=catalog.csv');
        res.send(csv);
    } catch (e) {
        console.error("[FB-CSV-CATALOG] Erro ao gerar catalog.csv:", e);
        res.status(500).send("Erro ao gerar catálogo.");
    }
});

// Publicar produto no Facebook Marketplace/Catálogo
app.post('/api/facebook/publish', async (req, res) => {
    const { productId } = req.body;
    try {
        const db = await readDb();
        const fbCreds = db.credentials.facebook;
        const prod = (db.shopifyProducts || []).find(p => p.id === productId);

        if (!prod) {
            return res.status(404).json({ error: "Produto do Shopify não encontrado." });
        }

        db.integrationLogs = db.integrationLogs || [];

        // Lógica de Sincronização Real vs Simulação
        if (fbCreds && fbCreds.accessToken && fbCreds.catalogId) {
            // Cenário Real: Enviar para API do Meta Catalog
            console.log(`[FB-CATALOG] Publicando produto ${prod.title} no catálogo ${fbCreds.catalogId}...`);
            
            const batchUrl = `https://graph.facebook.com/v18.0/${fbCreds.catalogId}/batch`;
            const payload = {
                requests: [
                    {
                        method: 'CREATE',
                        retailer_id: prod.id,
                        data: {
                            title: prod.title,
                            description: prod.description.substring(0, 1000) || prod.title,
                            image_link: prod.imageUrl || 'https://printoustudio3d.com/assets/no-image.png',
                            link: `https://printoustudio3d.com/products/${prod.handle}`,
                            brand: 'Printou3D',
                            price: Math.round(prod.price * 100), // Em centavos na API do Facebook
                            currency: 'BRL',
                            availability: prod.inventoryQuantity > 0 ? 'in stock' : 'out of stock',
                            condition: 'new'
                        }
                    }
                ]
            };

            const response = await fetch(batchUrl, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${fbCreds.accessToken}`
                },
                body: JSON.stringify(payload)
            });

            if (response.ok) {
                prod.facebookPublished = true;
                prod.facebookId = `fb_item_${Date.now()}`;
                
                db.integrationLogs.push({
                    id: `log_fb_pub_${Date.now()}`,
                    timestamp: new Date().toLocaleTimeString('pt-BR'),
                    type: 'success',
                    message: `📢 [FACEBOOK] Anúncio publicado no Marketplace para o item "${prod.title}".`
                });
                
                await saveDb(db);
                return res.json({ success: true, message: "Produto publicado no Facebook com sucesso!", published: true });
            } else {
                const errText = await response.text();
                throw new Error(`Erro na API do Facebook: ${errText}`);
            }
        } else {
            // Cenário de Simulação (para testes rápidos enquanto aprova chaves)
            console.log(`[FB-SIMULATION] Simulando publicação do produto ${prod.title}...`);
            prod.facebookPublished = true;
            prod.facebookId = `fb_sim_${Math.random().toString(36).slice(2, 9)}`;

            db.integrationLogs.push({
                id: `log_fb_pub_sim_${Date.now()}`,
                timestamp: new Date().toLocaleTimeString('pt-BR'),
                type: 'success',
                message: `📢 [FACEBOOK (SIMULADO)] Anúncio de teste publicado no Marketplace: "${prod.title}" — R$ ${prod.price.toFixed(2)}.`
            });

            // Adiciona mensagens simuladas desse produto para o chat inteligente
            db.facebookMessages = db.facebookMessages || [];
            
            const buyers = ['Gabriel Silva', 'Beatriz Costa', 'Marcos Oliveira'];
            const questions = [
                'Está disponível? Entrega em quanto tempo?',
                'Qual o preço final e tem outras cores?',
                'Aceita Pix? Consegue enviar hoje?'
            ];
            const randomIndex = Math.floor(Math.random() * buyers.length);

            db.facebookMessages.push({
                id: `msg_${Date.now()}`,
                buyerName: buyers[randomIndex],
                productTitle: prod.title,
                productUrl: `https://printoustudio3d.com/products/${prod.handle}`,
                messageText: questions[randomIndex],
                timestamp: new Date().toLocaleTimeString('pt-BR').substring(0, 5),
                replied: false,
                replyText: ''
            });

            await saveDb(db);
            return res.json({ 
                success: true, 
                message: "Produto publicado com sucesso! (Modo Simulado ativado. Nova pergunta recebida no chat!)", 
                published: true, 
                simulated: true 
            });
        }
    } catch (err) {
        console.error("[FB-PUBLISH] Erro ao publicar anúncio:", err);
        res.status(500).json({ error: `Erro ao publicar no Facebook: ${err.message}` });
    }
});

// Listar mensagens recebidas no Facebook Marketplace
app.get('/api/facebook/messages', async (req, res) => {
    try {
        const db = await readDb();
        res.json(db.facebookMessages || []);
    } catch (e) {
        res.status(500).json({ error: "Erro ao buscar mensagens do Facebook" });
    }
});

// Responder mensagem no chat do Facebook Marketplace (Auto ou Manual)
app.post('/api/facebook/messages/reply', async (req, res) => {
    const { messageId, replyText } = req.body;
    try {
        const db = await readDb();
        db.facebookMessages = db.facebookMessages || [];
        const msg = db.facebookMessages.find(m => m.id === messageId);

        if (!msg) {
            return res.status(404).json({ error: "Mensagem não encontrada." });
        }

        msg.replied = true;
        msg.replyText = replyText;

        // Log da resposta
        db.integrationLogs = db.integrationLogs || [];
        db.integrationLogs.push({
            id: `log_fb_reply_${Date.now()}`,
            timestamp: new Date().toLocaleTimeString('pt-BR'),
            type: 'info',
            message: `💬 [MESSENGER] Resposta enviada para ${msg.buyerName}: "${replyText.substring(0, 40)}..."`
        });

        await saveDb(db);
        res.json({ success: true, message: "Resposta enviada com sucesso!", messageObj: msg });
    } catch (e) {
        res.status(500).json({ error: "Erro ao enviar resposta" });
    }
});

// Endpoint para zerar todos os dados do banco (preservando credenciais e canais)
app.post('/api/data/reset', async (req, res) => {
    try {
        const db = await readDb();
        db.sales = [];
        db.expenses = [];
        db.products = [];
        db.filaments = [];
        db.suppliers = [];
        db.integrationLogs = [];
        await saveDb(db);
        res.json({ success: true, message: "Sistema resetado com sucesso! Pronto para uso real." });
    } catch (e) {
        console.error(e);
        res.status(500).json({ error: "Erro ao resetar dados do sistema" });
    }
});

// --- ROTAS DO CAIXA E BANCOS (NOVO) ---
app.post('/api/transactions', async (req, res) => {
    try {
        const { date, description, type, amount, accountId, category } = req.body;
        if (!date || !description || !type || !amount || !accountId) {
            return res.status(400).json({ error: "Faltam campos obrigatórios." });
        }
        const db = await readDb();
        
        const newTransaction = {
            id: Date.now().toString(),
            date, description, type, amount: parseFloat(amount), accountId, category: category || 'Outros'
        };
        
        db.transactions.unshift(newTransaction);
        await saveDb(db, ['transactions']);
        res.json({ success: true, transaction: newTransaction, transactions: db.transactions });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: "Erro ao registrar transação." });
    }
});

app.post('/api/transactions/transfer', async (req, res) => {
    try {
        const { date, amount, fromAccount, toAccount } = req.body;
        if (!date || !amount || !fromAccount || !toAccount) {
            return res.status(400).json({ error: "Faltam campos obrigatórios para transferência." });
        }
        const db = await readDb();
        
        const timestamp = Date.now().toString();
        
        const txOut = {
            id: timestamp + '-out',
            date,
            description: `Transferência enviada para ${db.accounts.find(a => a.id === toAccount)?.name || toAccount}`,
            type: 'OUT',
            amount: parseFloat(amount),
            accountId: fromAccount,
            category: 'Transferência'
        };
        
        const txIn = {
            id: timestamp + '-in',
            date,
            description: `Transferência recebida de ${db.accounts.find(a => a.id === fromAccount)?.name || fromAccount}`,
            type: 'IN',
            amount: parseFloat(amount),
            accountId: toAccount,
            category: 'Transferência'
        };
        
        db.transactions.unshift(txOut);
        db.transactions.unshift(txIn);
        await saveDb(db, ['transactions']);
        res.json({ success: true, transactions: db.transactions });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: "Erro ao registrar transferência." });
    }
});

app.put('/api/transactions/:id', async (req, res) => {
    try {
        const { date, description, amount, accountId, category } = req.body;
        if (!date || !description || amount === undefined || !accountId) {
            return res.status(400).json({ error: "Faltam campos obrigatórios." });
        }
        const db = await readDb();
        const idx = db.transactions.findIndex(t => t.id === req.params.id);
        if (idx === -1) {
            return res.status(404).json({ error: "Transação não encontrada." });
        }
        db.transactions[idx] = {
            ...db.transactions[idx],
            date,
            description,
            type: req.body.type || db.transactions[idx].type,
            amount: parseFloat(amount),
            accountId,
            category: category || 'Outros'
        };
        await saveDb(db, ['transactions']);
        res.json({ success: true, transaction: db.transactions[idx], transactions: db.transactions });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: "Erro ao atualizar transação." });
    }
});

app.delete('/api/transactions/:id', async (req, res) => {
    try {
        const db = await readDb();
        const initialLen = db.transactions.length;
        db.transactions = db.transactions.filter(t => t.id !== req.params.id);
        if (db.transactions.length === initialLen) {
            return res.status(404).json({ error: "Transação não encontrada." });
        }
        await saveDb(db, ['transactions']);
        res.json({ success: true, transactions: db.transactions });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: "Erro ao excluir transação." });
    }
});

// --- FIM ROTAS ---

// Endpoint Callback para OAuth 2.0 do Mercado Livre
app.get('/api/auth/mercadolivre/callback', async (req, res) => {
    const { code, state } = req.query; // state define se é 'ml1' ou 'ml2'
    if (!code) {
        return res.status(400).send("Código de autorização não fornecido");
    }
    
    try {
        const db = await readDb();
        const accountKey = state === 'ml2' ? 'mercadolivre2' : 'mercadolivre';
        const creds = db.credentials[accountKey];
        
        if (!creds || !creds.clientId || !creds.clientSecret) {
            return res.status(400).send("Credenciais do Mercado Livre não configuradas no servidor.");
        }
        
        // Determina a URL de callback dinâmica
        const host = req.get('host');
        const protocol = host.includes('localhost') ? 'http' : 'https';
        const redirectUri = `${protocol}://${host}/api/auth/mercadolivre/callback`;
        
        const tokenUrl = 'https://api.mercadolibre.com/oauth/token';
        const params = new URLSearchParams();
        params.append('grant_type', 'authorization_code');
        params.append('client_id', creds.clientId);
        params.append('client_secret', creds.clientSecret);
        params.append('code', code);
        params.append('redirect_uri', redirectUri);
        
        const response = await fetch(tokenUrl, {
            method: 'POST',
            headers: {
                'Accept': 'application/json',
                'Content-Type': 'application/x-www-form-urlencoded'
            },
            body: params
        });
        
        if (!response.ok) {
            const errText = await response.text();
            console.error("Erro na troca de token:", errText);
            return res.status(400).send(`Erro ao obter token do Mercado Livre: ${errText}`);
        }
        
        const tokenData = await response.json();
        
        // Salva os tokens no banco
        creds.accessToken = tokenData.access_token;
        creds.refreshToken = tokenData.refresh_token;
        creds.userId = String(tokenData.user_id);
        creds.tokenExpiresAt = Date.now() + (tokenData.expires_in * 1000);
        creds.status = 'Autorizado';
        
        await saveDb(db);
        
        // Redireciona de volta para o painel do aplicativo
        res.send(`
            <html>
                <head>
                    <title>Conectado ao Mercado Livre</title>
                    <script>
                        alert("Conta do Mercado Livre vinculada com sucesso!");
                        window.location.href = "/";
                    </script>
                </head>
                <body style="font-family: sans-serif; background-color: #14141b; color: #fff; text-align: center; padding-top: 50px;">
                    <h2>Conexão bem sucedida! Redirecionando...</h2>
                    <script>setTimeout(function(){ window.location.href = "/"; }, 1500);</script>
                </body>
            </html>
        `);
    } catch (err) {
        console.error(err);
        res.status(500).send("Erro interno ao processar autorização");
    }
});

// Endpoint para Autenticação (Login)
app.post('/api/auth/login', async (req, res) => {
    const { email, password } = req.body;
    try {
        const db = await readDb();
        const usersList = db.users || DEFAULT_DB.users;
        const user = usersList.find(u => u.email === email && u.password === password);
        
        if (user) {
            const { password, ...userSession } = user;
            res.json({ success: true, user: userSession });
        } else {
            res.status(401).json({ success: false, error: "E-mail ou senha incorretos!" });
        }
    } catch (e) {
        res.status(500).json({ error: "Erro interno no servidor de autenticação" });
    }
});

// Endpoint para puxar o estoque de filamentos do Mercado Livre (e imagem)
app.get('/api/sync-ml-stock', async (req, res) => {
    try {
        const db = await readDb();
        
        const accessToken = (await getValidAccessToken('mercadolivre', db)) || (await getValidAccessToken('mercadolivre2', db));
        if (!accessToken) {
            return res.status(400).json({ error: "Mercado Livre não está conectado ou a autorização expirou. Por favor, reconecte na aba Integrações." });
        }
        
        let updatedCount = 0;
        
        // Puxar estoque APENAS para produtos que sejam filamentos (evita atualizar produtos 3D sob demanda)
        const produtosParaAtualizar = (db.products || []).filter(p => {
            const hasMlb = (p.externalIds && p.externalIds.some(id => id.startsWith('MLB'))) || (p.id && p.id.startsWith('MLB'));
            const isFilament = p.name && p.name.toLowerCase().includes('filament');
            return hasMlb && isFilament;
        });
        
        const chunkSize = 20;
        for (let i = 0; i < produtosParaAtualizar.length; i += chunkSize) {
            const chunk = produtosParaAtualizar.slice(i, i + chunkSize);
            const idsStr = chunk.map(p => {
                return (p.externalIds && p.externalIds.find(id => id.startsWith("MLB"))) || p.id;
            }).filter(Boolean).join(",");
            
            if (!idsStr) continue;
            
            try {
                const response = await fetch(`https://api.mercadolibre.com/items?ids=${idsStr}&attributes=id,title,price,pictures,secure_thumbnail,thumbnail,available_quantity,variations`, {
                    headers: { "Authorization": `Bearer ${accessToken}` }
                });
                
                if (response.ok) {
                    const itemsData = await response.json();
                    
                    for (const itemRes of itemsData) {
                        if (itemRes.code !== 200 || !itemRes.body) continue;
                        const itemData = itemRes.body;
                        
                        const prod = produtosParaAtualizar.find(p => 
                            (p.externalIds && p.externalIds.includes(itemData.id)) || p.id === itemData.id
                        );
                        if (!prod) continue;
                        
                        let changed = false;
                        
                        // Busca estoque somando todas as variações se existirem, senão pega da raiz
                        let novoEstoque = 0;
                        if (itemData.variations && itemData.variations.length > 0) {
                            novoEstoque = itemData.variations.reduce((acc, v) => acc + (parseInt(v.available_quantity) || 0), 0);
                        } else {
                            novoEstoque = parseInt(itemData.available_quantity) || 0;
                        }
                        
                        if (prod.stock !== novoEstoque) {
                            prod.stock = novoEstoque;
                            changed = true;
                            console.log(`[SYNC-ML-PULL] Atualizado estoque de "${prod.name}" para ${novoEstoque} un.`);
                        }
                        
                        let novaImagem = null;
                        if (itemData.pictures && itemData.pictures.length > 0) {
                            novaImagem = itemData.pictures[0].secure_url || itemData.pictures[0].url;
                        } else if (itemData.secure_thumbnail) {
                            novaImagem = itemData.secure_thumbnail;
                        } else if (itemData.thumbnail) {
                            novaImagem = itemData.thumbnail.replace("-I.jpg", "-O.jpg");
                        }
                        
                        if (novaImagem && prod.image !== novaImagem) {
                            prod.image = novaImagem;
                            changed = true;
                            console.log(`[SYNC-ML-PULL] Atualizada imagem de "${prod.name}".`);
                        }
                        
                        if (changed) {
                            updatedCount++;
                        }
                    }
                }
            } catch (err) {
                console.error(`[SYNC-ML-PULL] Erro ao consultar ${mlbId}:`, err.message);
            }
        }
        
        // Limpa produtos antigos (PRD-) e não-filamentos importados para manter o estoque limpo
        const originalCount = db.products.length;
        db.products = db.products.filter(p => {
            const hasMlb = (p.externalIds && p.externalIds.some(id => id.startsWith('MLB'))) || (p.id && p.id.startsWith('MLB'));
            // Se NÃO tem MLB, é um produto manual ou de outra plataforma. Mantém no banco!
            if (!hasMlb) return true;
            // Se TEM MLB, mantém apenas se for filamento
            return p.name && p.name.toLowerCase().includes('filament');
        });
        
        if (updatedCount > 0 || db.products.length !== originalCount) {
            await saveDb(db);
        }
        
        res.json({ success: true, message: `Sincronização concluída! ${updatedCount} filamentos tiveram dados/imagens/estoque atualizados.` });
    } catch (e) {
        console.error("[SYNC-ML-PULL] Erro geral:", e);
        res.status(500).json({ error: "Erro ao sincronizar estoque." });
    }
});

// Endpoint para importar catálogo completo do Mercado Livre
app.get('/api/import-ml-catalog', async (req, res) => {
    try {
        const db = await readDb();
        const accessToken = (await getValidAccessToken('mercadolivre', db)) || (await getValidAccessToken('mercadolivre2', db));
        if (!accessToken) {
            return res.status(400).json({ error: "Mercado Livre não está conectado ou a autorização expirou. Por favor, reconecte na aba Integrações." });
        }

        const userRes = await fetch('https://api.mercadolibre.com/users/me', {
            headers: { 'Authorization': `Bearer ${accessToken}` }
        });
        if (!userRes.ok) {
            const errText = await userRes.text();
            throw new Error(`Falha API ML (users/me): Status ${userRes.status} - ${errText}`);
        }
        const userData = await userRes.json();
        const userId = userData.id;

        // Varredura completa (search_type=scan com scroll_id) sem limite de 100 anúncios!
        const mlbIds = [];
        let scrollId = null;
        while (true) {
            const scanUrl = scrollId
                ? `https://api.mercadolibre.com/users/${userId}/items/search?search_type=scan&status=active&limit=100&scroll_id=${encodeURIComponent(scrollId)}`
                : `https://api.mercadolibre.com/users/${userId}/items/search?search_type=scan&status=active&limit=100`;
            const searchRes = await fetch(scanUrl, {
                headers: { 'Authorization': `Bearer ${accessToken}` }
            });
            if (!searchRes.ok) break;
            const searchData = await searchRes.json();
            const results = searchData.results || [];
            if (results.length === 0) break;
            mlbIds.push(...results);
            scrollId = searchData.scroll_id;
            if (!scrollId) break;
        }

        if (mlbIds.length === 0) {
            return res.json({ success: true, message: "Nenhum anúncio ativo encontrado no Mercado Livre." });
        }

        const existingMlbs = new Set();
        (db.products || []).forEach(p => {
            if (p.id && String(p.id).startsWith('MLB')) existingMlbs.add(String(p.id).toUpperCase());
            if (p.sku && String(p.sku).startsWith('MLB')) existingMlbs.add(String(p.sku).toUpperCase());
            if (Array.isArray(p.externalIds)) {
                p.externalIds.forEach(id => {
                    if (String(id).startsWith('MLB')) existingMlbs.add(String(id).toUpperCase());
                });
            }
        });

        const newMlbIds = mlbIds.filter(id => !existingMlbs.has(String(id).toUpperCase()));
        if (newMlbIds.length === 0) {
            return res.json({ success: true, message: `Todos os seus ${mlbIds.length} anúncios ativos do Mercado Livre já estão cadastrados e vinculados no Hub!` });
        }

        let importedCount = 0;
        let linkedTwinCount = 0;
        const isFilRoll = isRealFilamentName;

        for (let i = 0; i < newMlbIds.length; i += 20) {
            const batch = newMlbIds.slice(i, i + 20);
            const itemRes = await fetch(`https://api.mercadolibre.com/items?ids=${batch.join(',')}`, {
                headers: { 'Authorization': `Bearer ${accessToken}` }
            });
            if (!itemRes.ok) continue;
            const batchData = await itemRes.json();

            for (const entry of batchData) {
                if (entry.code !== 200 || !entry.body) continue;
                const itemData = entry.body;
                const mlbId = itemData.id;
                const skuAttr = (itemData.attributes || []).find(a => a.id === 'SELLER_SKU')?.value_name;
                const rawSku = String(itemData.seller_custom_field || skuAttr || mlbId).trim().toUpperCase();

                // Mercado Livre é 100% somente leitura — nunca enviar PUT para alterar anúncios no ML!

                // Verifica se já existe um produto irmão com o mesmo SKU no Hub
                const twinMaster = (db.products || []).find(p =>
                    String(p.id).toUpperCase() === rawSku ||
                    String(p.sku || '').toUpperCase() === rawSku ||
                    (Array.isArray(p.externalIds) && p.externalIds.some(e => String(e).toUpperCase() === rawSku))
                );

                if (twinMaster) {
                    twinMaster.externalIds = Array.from(new Set([...(twinMaster.externalIds || []), mlbId, rawSku]));
                    linkedTwinCount++;
                    continue;
                }

                let imageUrl = '';
                if (itemData.pictures && itemData.pictures.length > 0) {
                    imageUrl = itemData.pictures[0].secure_url || itemData.pictures[0].url;
                } else if (itemData.secure_thumbnail) {
                    imageUrl = itemData.secure_thumbnail;
                } else if (itemData.thumbnail) {
                    imageUrl = itemData.thumbnail.replace('-I.jpg', '-O.jpg');
                }

                const isFil = isFilRoll(itemData.title);
                const newProduct = {
                    id: rawSku,
                    name: itemData.title,
                    sku: rawSku,
                    type: isFil ? 'resale' : '3d',
                    stock: isFil ? (parseInt(itemData.available_quantity) || 0) : 0,
                    alertThreshold: isFil ? 3 : 0,
                    acquisitionCost: isFil ? 75.00 : 3.50,
                    price: parseFloat(itemData.price) || 0.00,
                    supplierId: '',
                    image: imageUrl,
                    externalIds: Array.from(new Set([rawSku, mlbId]))
                };

                db.products = db.products || [];
                db.products.push(newProduct);
                importedCount++;
            }
        }

        if (importedCount > 0 || linkedTwinCount > 0) {
            await saveDb(db);
        }

        res.json({
            success: true,
            message: `Varredura completa (${mlbIds.length} anúncios ativos no ML): ${importedCount} novos produtos cadastrados e ${linkedTwinCount} anúncios gêmeos vinculados automaticamente!`
        });
    } catch (e) {
        console.error("[IMPORT ML] Erro geral:", e);
        res.status(500).json({ error: e.message || "Erro ao importar catálogo do Mercado Livre." });
    }
});

app.post('/api/import-ml-catalog-from-list', async (req, res) => {
    try {
        const { mlbIds } = req.body;
        if (!mlbIds || !Array.isArray(mlbIds) || mlbIds.length === 0) {
            return res.status(400).json({ error: "Nenhum código MLB fornecido." });
        }

        const db = await readDb();
        const accessToken = (await getValidAccessToken('mercadolivre', db)) || (await getValidAccessToken('mercadolivre2', db));
        if (!accessToken) {
            return res.status(400).json({ error: "Mercado Livre não conectado." });
        }

        const existingMlbs = new Set();
        (db.products || []).forEach(p => {
            if (p.externalIds) p.externalIds.forEach(id => {
                if (id.startsWith('MLB')) existingMlbs.add(id);
            });
            if (p.id && p.id.startsWith('MLB')) {
                existingMlbs.add(p.id);
            }
        });

        // Limpa e extrai os IDs corretamente da lista (remove espaços, garante prefixo MLB)
        const cleanedMlbIds = mlbIds
            .map(id => id.trim().toUpperCase())
            .filter(id => id.startsWith('MLB'));

        const newMlbIds = [...new Set(cleanedMlbIds)].filter(id => !existingMlbs.has(id));
        
        if (newMlbIds.length === 0) {
            return res.json({ success: true, message: "Todos os códigos fornecidos já estão cadastrados na plataforma." });
        }

        let importedCount = 0;
        
        const chunkSize = 20;
        for (let i = 0; i < newMlbIds.length; i += chunkSize) {
            const chunk = newMlbIds.slice(i, i + chunkSize);
            const idsStr = chunk.join(',');

            try {
                const itemRes = await fetch(`https://api.mercadolibre.com/items?ids=${idsStr}&attributes=id,title,price,available_quantity,pictures,seller_custom_field,thumbnail,secure_thumbnail`, {
                    headers: { 'Authorization': `Bearer ${accessToken}` }
                });
                
                if (!itemRes.ok) {
                    console.error(`[IMPORT ML LIST] Erro no lote ${idsStr}:`, await itemRes.text());
                    continue;
                }
                
                const responseData = await itemRes.json();
                
                for (const itemObj of responseData) {
                    if (itemObj.code !== 200) continue;
                    const itemData = itemObj.body;
                    const mlbId = itemData.id;
                    
                    let imageUrl = '';
                    if (itemData.pictures && itemData.pictures.length > 0) {
                        imageUrl = itemData.pictures[0].secure_url || itemData.pictures[0].url;
                    } else if (itemData.secure_thumbnail) {
                        imageUrl = itemData.secure_thumbnail;
                    } else if (itemData.thumbnail) {
                        imageUrl = itemData.thumbnail.replace('-I.jpg', '-O.jpg');
                    }
                    
                    const newProduct = {
                        id: 'p_ml_' + Date.now().toString().slice(-6) + Math.random().toString(36).substr(2, 4),
                        name: itemData.title,
                        sku: itemData.seller_custom_field || mlbId,
                        type: 'resale',
                        stock: itemData.available_quantity ? parseInt(itemData.available_quantity) : 0,
                        alertThreshold: 3,
                        acquisitionCost: 0.00,
                        price: parseFloat(itemData.price) || 0.00,
                        supplierId: '',
                        image: imageUrl,
                        externalIds: [mlbId]
                    };
                    
                    if (!db.products) db.products = [];
                    db.products.push(newProduct);
                    importedCount++;
                }
            } catch (err) {
                console.error("[IMPORT ML LIST] Erro fatal no lote:", err.message);
            }
        }

        if (importedCount > 0) {
            await saveDb(db);
        }

        res.json({ success: true, message: `Catálogo importado com sucesso via lista manual! ${importedCount} novos produtos foram cadastrados.` });
    } catch (e) {
        console.error("[IMPORT ML LIST] Erro geral:", e);
        res.status(500).json({ error: e.message || "Erro ao processar a lista de anúncios." });
    }
});

// Rota de fallback para entregar o React App (Single Page Application)

// ==========================================
// INTEGRAÇÃO TINY ERP - EMISSÃO DE NFE
// ==========================================
app.post('/api/tiny/emitir-nfe', async (req, res) => {
    try {
        const { saleId, orderIdEcommerce } = req.body;
        if (!saleId || !orderIdEcommerce) {
            return res.status(400).json({ error: "Faltam parâmetros obrigatórios (saleId ou orderIdEcommerce)." });
        }

        const db = await readDb();
        const tinyToken = db.credentials?.tiny?.token;
        if (!tinyToken) {
            return res.status(400).json({ error: "Token do Tiny ERP não configurado. Vá em Integrações e adicione seu token." });
        }

        // 1. Pesquisar o pedido no Tiny usando o número do Ecommerce (ID do ML)
        const formPesquisa = new URLSearchParams();
        formPesquisa.append('token', tinyToken);
        formPesquisa.append('numeroEcommerce', orderIdEcommerce);
        formPesquisa.append('formato', 'JSON');

        const resPesquisa = await fetch('https://api.tiny.com.br/api2/pedidos.pesquisa.php', {
            method: 'POST',
            body: formPesquisa
        });
        
        const dataPesquisa = await resPesquisa.json();
        if (dataPesquisa.retorno.status === 'Erro') {
            return res.status(400).json({ error: `O pedido ${orderIdEcommerce} não foi encontrado no Tiny. Verifique se ele já foi importado pelo Tiny (Erro: ${dataPesquisa.retorno.erros[0].erro})` });
        }

        const pedidos = dataPesquisa.retorno.pedidos;
        if (!pedidos || pedidos.length === 0) {
            return res.status(404).json({ error: `Pedido ${orderIdEcommerce} não encontrado no Tiny. Certifique-se de que a integração do Tiny já puxou essa venda.` });
        }

        const tinyPedidoId = pedidos[0].pedido.id;

        // 2. Gerar a Nota Fiscal a partir do Pedido
        const formGerar = new URLSearchParams();
        formGerar.append('token', tinyToken);
        formGerar.append('id', tinyPedidoId);
        formGerar.append('formato', 'JSON');

        const resGerar = await fetch('https://api.tiny.com.br/api2/gerar.nota.fiscal.pedido.php', {
            method: 'POST',
            body: formGerar
        });

        const dataGerar = await resGerar.json();
        
        // Verifica se a nota já foi gerada antes e apenas pega o ID dela
        let idNotaFiscal = null;
        if (dataGerar.retorno.status === 'Erro') {
            const errorMsg = dataGerar.retorno.erros[0].erro;
            // Se o erro for que a nota já existe, precisamos pegar o id de outra forma.
            // Para simplificar, se a nota já foi faturada, o campo id_nota_fiscal vem na pesquisa do pedido.
            if (pedidos[0].pedido.id_nota_fiscal && pedidos[0].pedido.id_nota_fiscal !== "0") {
                idNotaFiscal = pedidos[0].pedido.id_nota_fiscal;
            } else {
                return res.status(400).json({ error: `Erro ao gerar Nota Fiscal no Tiny: ${errorMsg}` });
            }
        } else {
            idNotaFiscal = dataGerar.retorno.registros[0].registro.idNotaFiscal;
        }

        if (!idNotaFiscal) {
            return res.status(400).json({ error: "Falha ao obter o ID da Nota Fiscal gerada." });
        }

        // 3. Emitir a Nota Fiscal na Sefaz
        const formEmitir = new URLSearchParams();
        formEmitir.append('token', tinyToken);
        formEmitir.append('id', idNotaFiscal);
        formEmitir.append('formato', 'JSON');

        const resEmitir = await fetch('https://api.tiny.com.br/api2/nota.fiscal.emitir.php', {
            method: 'POST',
            body: formEmitir
        });

        const dataEmitir = await resEmitir.json();
        if (dataEmitir.retorno.status === 'Erro') {
            // Se o erro for "Nota Fiscal Eletrônica já está com a situação Autorizada"
            if (dataEmitir.retorno.erros[0].erro.includes('Autorizada')) {
                 // Nota já emitida, apenas vamos pegar o link a seguir.
            } else {
                return res.status(400).json({ error: `Erro ao emitir Nota na SEFAZ: ${dataEmitir.retorno.erros[0].erro}` });
            }
        }

        // 4. Se a emissão retornou o link diretamente:
        let linkDanfe = dataEmitir.retorno?.link_danfe;

        // Se a nota já estava emitida, a API nota.fiscal.emitir retorna erro (tratado acima) sem o link.
        // Precisamos obter o link com a API obter.link
        if (!linkDanfe) {
            const formLink = new URLSearchParams();
            formLink.append('token', tinyToken);
            formLink.append('id', idNotaFiscal);
            formLink.append('formato', 'JSON');
            
            const resLink = await fetch('https://api.tiny.com.br/api2/nota.fiscal.obter.link.php', {
                method: 'POST',
                body: formLink
            });
            const dataLink = await resLink.json();
            if (dataLink.retorno.status === 'OK') {
                linkDanfe = dataLink.retorno.link_danfe;
            }
        }

        if (linkDanfe) {
            res.json({ success: true, link: linkDanfe, message: "Nota Fiscal emitida com sucesso!" });
        } else {
            res.status(400).json({ error: "A nota parece ter sido emitida, mas o Tiny não retornou o link do PDF." });
        }

    } catch (err) {
        console.error("Erro interno NFe Tiny:", err);
        res.status(500).json({ error: "Erro interno ao processar a emissão com o Tiny." });
    }
});

// Função para buscar credenciais do TikTok Shop no banco
async function getTikTokShopCredentials() {
    try {
        const sysDoc = await sysCol.findOne({ _id: "tiktok_shop_credentials" });
        return sysDoc || null;
    } catch (e) {
        console.error("Erro ao buscar credenciais do TikTok Shop:", e);
        return null;
    }
}

// Endpoint para receber configurações e credenciais do frontend
app.post('/api/channels/tiktok/config', async (req, res) => {
    try {
        const { appKey, appSecret, accessToken, shopId } = req.body;
        
        await withDbLock(async () => {
            await sysCol.updateOne(
                { _id: "tiktok_shop_credentials" },
                { 
                    $set: { 
                        appKey,
                        appSecret,
                        accessToken,
                        shopId,
                        updatedAt: new Date().toISOString()
                    }
                },
                { upsert: true }
            );
        });

        res.json({ success: true, message: "Credenciais do TikTok Shop salvas com sucesso." });
    } catch (error) {
        console.error("Erro ao salvar config do TikTok Shop:", error);
        res.status(500).json({ success: false, error: "Erro interno ao salvar configurações." });
    }
});

// Endpoint base para listar produtos no TikTok Shop (Simulação/Preparo)
app.get('/api/channels/tiktok/products', async (req, res) => {
    try {
        const creds = await getTikTokShopCredentials();
        if (!creds || !creds.appKey) {
            return res.status(400).json({ success: false, error: "Credenciais do TikTok Shop não configuradas." });
        }
        
        // Em produção, isso faria uma chamada para a API do TikTok.
        res.json({ success: true, data: [] });
    } catch (error) {
        console.error("Erro ao buscar produtos no TikTok:", error);
        res.status(500).json({ success: false, error: "Erro ao comunicar com TikTok Shop." });
    }
});

// Endpoint para iniciar o fluxo OAuth
app.get('/api/channels/tiktok/auth', async (req, res) => {
    const appKey = req.query.appKey;
    if(!appKey) return res.status(400).send("App Key is required");
    // Redireciona para a página de autorização do TikTok
    const redirectUrl = `https://services.tiktokshop.com/open/authorize?service_id=${appKey}`;
    res.redirect(redirectUrl);
});

// Callback do OAuth do TikTok
app.get('/api/channels/tiktok/callback', async (req, res) => {
    const { code } = req.query;
    if(!code) return res.status(400).send("Authorization code missing.");

    try {
        const creds = await getTikTokShopCredentials();
        if(!creds || !creds.appKey || !creds.appSecret) {
            return res.status(400).send("App Key e App Secret não configurados no sistema. Volte e salve-os primeiro.");
        }

        const tokenUrl = `https://auth.tiktok-shops.com/api/v2/token/get?app_key=${creds.appKey}&app_secret=${creds.appSecret}&auth_code=${code}&grant_type=authorized_code`;
        // Fetch nativo global do Node 24
        const fetch = globalThis.fetch;
        const tokenRes = await fetch(tokenUrl);
        const tokenData = await tokenRes.json();

        if (tokenData.code === 0 && tokenData.data) {
            const { access_token, refresh_token, seller_name } = tokenData.data;

            await withDbLock(async () => {
                await sysCol.updateOne(
                    { _id: "tiktok_shop_credentials" },
                    { 
                        $set: { 
                            accessToken: access_token,
                            refreshToken: refresh_token,
                            sellerName: seller_name,
                            updatedAt: new Date().toISOString()
                        }
                    }
                );
            });

            res.send("<html><body><div style='font-family: sans-serif; text-align: center; padding: 50px;'><h2 style='color: #fe0979;'>TikTok Shop Autorizado com Sucesso!</h2><p>Você pode fechar esta aba e voltar para o Printou Sales Hub.</p></div><script>setTimeout(() => window.close(), 3000);</script></body></html>");
        } else {
            console.error("TikTok Token Error:", tokenData);
            res.status(500).send(`Erro ao obter token do TikTok: ${tokenData.message || JSON.stringify(tokenData)}`);
        }
    } catch(e) {
        console.error("Callback Error:", e);
        res.status(500).send("Erro interno ao processar callback do TikTok.");
    }
});


// crypto imported at top

// ==========================================
// TIKTOK SHOP API FUNCTIONS
// ==========================================
function generateTikTokSignature(appSecret, path, queries, bodyString = '') {
    const keys = Object.keys(queries).filter(k => k !== 'sign' && k !== 'access_token').sort();
    let stringToSign = path;
    for (const key of keys) {
        stringToSign += `${key}${queries[key]}`;
    }
    stringToSign += bodyString;
    return crypto.createHmac('sha256', appSecret).update(stringToSign).digest('hex');
}

async function fetchTikTokOrderDetails(orderId, creds) {
    if (!creds || !creds.appKey || !creds.appSecret || !creds.accessToken) {
        throw new Error("Credenciais do TikTok incompletas");
    }

    const timestamp = Math.floor(Date.now() / 1000).toString();
    const path = '/order/202309/orders';
    const queries = {
        app_key: creds.appKey,
        timestamp: timestamp,
        ids: orderId
    };

    const sign = generateTikTokSignature(creds.appSecret, path, queries, '');
    const url = `https://open-api.tiktokglobalshop.com${path}?app_key=${creds.appKey}&timestamp=${timestamp}&ids=${orderId}&sign=${sign}`;

    // Fetch nativo global do Node 24
        const fetch = globalThis.fetch;
    const res = await fetch(url, {
        method: 'GET',
        headers: {
            'x-tts-access-token': creds.accessToken,
            'Content-Type': 'application/json'
        }
    });

    const data = await res.json();
    if (data.code !== 0) {
        throw new Error(`Erro na API TikTok: ${JSON.stringify(data)}`);
    }

    const orderData = data.data && data.data.orders && data.data.orders[0];
    if (!orderData) throw new Error("Pedido não encontrado na API do TikTok");

    return {
        grossValue: parseFloat(orderData.payment?.total_amount) || 0,
        shipping: parseFloat(orderData.payment?.shipping_fee) || 0,
        productId: (orderData.line_items && orderData.line_items.length > 0) ? orderData.line_items[0].product_id : 'tiktok_item',
        quantity: (orderData.line_items && orderData.line_items.length > 0) ? orderData.line_items.reduce((acc, curr) => acc + (curr.quantity||1), 0) : 1,
        title: (orderData.line_items && orderData.line_items.length > 0) ? orderData.line_items[0].product_name : 'Produto TikTok',
        buyer: orderData.buyer_email || orderData.buyer_message || 'Comprador TikTok'
    };
}

// Endpoint Webhook do TikTok Shop para notificações em tempo real
app.post('/api/webhooks/tiktokshop', async (req, res) => {
    console.log("=========================================");
    console.log("🎟️ [TIKTOK WEBHOOK] NOTIFICAÇÃO RECEBIDA");
    
    try {
        const payload = req.body;
        if (payload.type === 1 && payload.data && payload.data.order_id) {
            const orderId = payload.data.order_id;
            const status = payload.data.order_status;
            
            const db = await readDb();
            const existingSale = db.sales.find(s => s.id === orderId || s.externalId === orderId);
            
            if (!existingSale) {
                console.log(`[TIKTOK] Buscando detalhes do pedido ${orderId} via API...`);
                const creds = await getTikTokShopCredentials();
                
                let orderDetails = { grossValue: 0, shipping: 0, productId: 'pendente_sincronizacao', quantity: 1 };
                let fetchSuccess = false;
                
                try {
                    orderDetails = await fetchTikTokOrderDetails(orderId, creds);
                    fetchSuccess = true;
                    console.log(`[TIKTOK] Dados do pedido ${orderId} obtidos com sucesso!`);
                } catch (apiErr) {
                    console.error(`[TIKTOK] Falha ao buscar API, usando fallback. Erro:`, apiErr.message);
                }

                const newSale = {
                    id: orderId,
                    externalId: orderId,
                    date: new Date().toISOString(),
                    channelId: 'tiktok',
                    productId: orderDetails.productId,
                    quantity: orderDetails.quantity,
                    grossValue: orderDetails.grossValue,
                    discount: 0,
                    shipping: orderDetails.shipping,
                    status: (status === 'UNPAID' || status === '110') ? 'Pendente' : 'Pago',
                    notes: fetchSuccess ? `Produto: ${orderDetails.title}` : 'Venda importada via Webhook. Erro ao buscar detalhes da API (verifique as credenciais do TikTok).'
                };
                
                db.sales.push(newSale);
                
                db.integrationLogs = db.integrationLogs || [];
                db.integrationLogs.push({
                    id: Date.now().toString(),
                    date: new Date().toISOString(),
                    type: fetchSuccess ? 'success' : 'warning',
                    message: fetchSuccess ? `Venda do TikTok ${orderId} sincronizada com sucesso (${orderDetails.title})` : `Venda do TikTok ${orderId} recebida, mas falhou ao buscar detalhes na API.`
                });
                
                await saveDb(db);
                console.log(`[TIKTOK WEBHOOK] Venda ${orderId} registrada no sistema!`);
            } else {
                if (status === 'AWAITING_SHIPMENT' || status === '111' || status === '112') existingSale.status = 'Pago';
                else if (status === 'SHIPPED' || status === '114') existingSale.status = 'Enviado';
                else if (status === 'CANCELLED' || status === '121' || status === '122') existingSale.status = 'Cancelado';
                else if (status === 'COMPLETED' || status === '130') existingSale.status = 'Entregue';
                
                await saveDb(db);
            }
        }
    } catch (e) {
        console.error("[TIKTOK WEBHOOK] Erro ao processar webhook:", e);
    }

    res.status(200).json({ success: true, message: "Webhook processado" });
});




// Cleaning helper for sales saved in MongoDB Atlas
async function sanitizeMongoSalesOnStartup() {
    try {
        const freshDb = await readDb();
        if (!freshDb.sales) return;
        let updated = false;

        freshDb.sales.forEach(s => {
            const qty = s.quantity || 1;
            const prod = freshDb.products?.find(p => p.id === s.productId || (p.externalIds && p.externalIds.includes(s.productId)));
            const chan = freshDb.channels?.find(c => c.id === s.channelId);

            if (s.channelId === 'direta' || s.channelId === 'tiktok' || s.channelId === 'shopee') {
                if (s.shipping === '20.75' || s.shipping === 20.75 || s.shipping === '21.15' || s.shipping === 21.15 || s.shipping === '19.90' || s.shipping === 19.90 || ((s.channelId === 'tiktok' || s.channelId === 'shopee') && parseFloat(s.shipping) > 0)) {
                    s.shipping = (s.channelId === 'tiktok' || s.channelId === 'shopee') ? 0 : '0.00';
                    updated = true;
                }
            } else {
                // Para Mercado Livre / Shopee / Canais Online:
                // Se a venda estiver com frete inflado (> R$ 25 * qty) vindo da API da transportadora, recalcula para o custo subsidiado do vendedor
                let expectedShipping = 0;
                if (prod && prod.customShippingCost && parseFloat(prod.customShippingCost) > 0) {
                    expectedShipping = parseFloat(prod.customShippingCost) * qty;
                } else if (chan && chan.defaultSellerShippingCost) {
                    expectedShipping = parseFloat(chan.defaultSellerShippingCost) * qty;
                } else {
                    expectedShipping = 20.75 * qty;
                }

                const currentShip = parseFloat(s.shipping) || 0;
                if (currentShip > expectedShipping + 0.05 || currentShip === 0) {
                    console.log(`[STARTUP-CLEAN] Corrigindo frete da Venda #${s.id}: De R$ ${s.shipping} para R$ ${expectedShipping.toFixed(2)}`);
                    s.shipping = expectedShipping.toFixed(2);
                    updated = true;
                }
            }
        });

        if (updated) {
            await saveDb(freshDb);
            console.log('[STARTUP-CLEAN] ✅ Banco de dados no MongoDB limpo e sincronizado com sucesso!');
        }
    } catch (e) {
        console.error('[STARTUP-CLEAN] Erro na limpeza inicial:', e.message);
    }
}


// ==========================================
// INTEGRAÇÃO BLING ERP (API V3 - OAUTH 2.0)
// ==========================================

async function getBlingCredentials() {
    const db = await readDb();
    if (!db.credentials) db.credentials = {};
    if (!db.credentials.bling) {
        db.credentials.bling = {
            clientId: '63a2a2533ac106884f0781ab68a657a8d60a1143',
            clientSecret: 'd85edbaa46bd2878a94756749a3a0fbd90f019deb226b497c9f126b70aad',
            accessToken: '',
            refreshToken: '',
            expiresAt: null,
            status: 'Pendente'
        };
        await saveDb(db);
    }
    return db.credentials.bling;
}

async function getBlingValidAccessToken() {
    if (blingRefreshPromise) {
        return await blingRefreshPromise;
    }

    const db = await readDb();
    const bling = db.credentials?.bling;
    if (!bling || !bling.clientId || !bling.clientSecret) {
        throw new Error("Credenciais do Bling não configuradas.");
    }
    if (!bling.accessToken) {
        throw new Error("Conta do Bling ainda não foi autorizada. Clique em 'Conectar com Bling'.");
    }

    // Se o token ainda é válido (com margem de 5 minutos), retorna ele
    if (bling.expiresAt && Date.now() < (bling.expiresAt - 300000)) {
        return bling.accessToken;
    }

    // Se expirou e temos refresh_token, faz a renovação automática com lock contra concorrência
    if (bling.refreshToken) {
        blingRefreshPromise = (async () => {
            try {
                console.log("[BLING] Renovando Access Token expirado via Refresh Token...");
                const clientId = bling?.clientId || '63a2a2533ac106884f0781ab68a657a8d60a1143';
                const clientSecret = bling?.clientSecret || 'd85edbaa46bd2878a94756749a3a0fbd90f019deb226b497c9f126b70aad';
                const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
                const fetch = globalThis.fetch;

                const res = await fetch('https://api.bling.com.br/Api/v3/oauth/token', {
                    method: 'POST',
                    headers: {
                        'Authorization': `Basic ${basicAuth}`,
                        'Content-Type': 'application/x-www-form-urlencoded',
                        'Accept': 'application/json'
                    },
                    body: new URLSearchParams({
                        grant_type: 'refresh_token',
                        refresh_token: bling.refreshToken
                    })
                });

                const tokenData = await res.json();
                if (tokenData.access_token) {
                    bling.accessToken = tokenData.access_token;
                    if (tokenData.refresh_token) bling.refreshToken = tokenData.refresh_token;
                    bling.expiresAt = Date.now() + (tokenData.expires_in * 1000);
                    bling.status = 'Conectado';
                    latestBlingCredentials = { ...bling };
                    if (sysCol) {
                        await sysCol.updateOne({ _id: 'main' }, { $set: { 'credentials.bling': latestBlingCredentials } });
                    }
                    await saveDb(db);
                    console.log("[BLING] Token renovado com sucesso!");
                    return bling.accessToken;
                } else {
                    console.error("[BLING] Falha ao renovar token:", tokenData);
                    bling.status = 'Expirado';
                    if (latestBlingCredentials) latestBlingCredentials.status = 'Expirado';
                    if (sysCol) {
                        await sysCol.updateOne({ _id: 'main' }, { $set: { 'credentials.bling.status': 'Expirado' } });
                    }
                    throw new Error("Sessão do Bling expirou. Por favor, reconecte sua conta do Bling.");
                }
            } finally {
                blingRefreshPromise = null;
            }
        })();
        return await blingRefreshPromise;
    }

    return bling.accessToken;
}

// Salvar configurações manuais do Bling
app.post('/api/settings/bling', async (req, res) => {
    try {
        const { clientId, clientSecret } = req.body;
        const db = await readDb();
        if (!db.credentials) db.credentials = {};
        db.credentials.bling = {
            ...(db.credentials.bling || {}),
            clientId: clientId || db.credentials.bling?.clientId,
            clientSecret: clientSecret || db.credentials.bling?.clientSecret
        };
        await saveDb(db);
        res.json({ success: true, message: "Configurações do Bling salvas!" });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Endpoint Callback OAuth 2.0 do Bling
app.get('/api/auth/bling/callback', async (req, res) => {
    const { code, error, error_description } = req.query;

    if (error) {
        console.error("[BLING CALLBACK ERROR]:", error, error_description);
        return res.status(400).send(`Erro na autorização do Bling: ${error_description || error}`);
    }

    if (!code) {
        return res.status(400).send("Código de autorização não recebido do Bling.");
    }

    try {
        console.log("[BLING] Trocando código de autorização por Access Token...");
        const db = await readDb();
        const bling = db.credentials?.bling || await getBlingCredentials();

        const clientId = bling?.clientId || '63a2a2533ac106884f0781ab68a657a8d60a1143';
        const clientSecret = bling?.clientSecret || 'd85edbaa46bd2878a94756749a3a0fbd90f019deb226b497c9f126b70aad';
        const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
        // Fetch nativo global do Node 24
        const fetch = globalThis.fetch;

        const tokenRes = await fetch('https://api.bling.com.br/Api/v3/oauth/token', {
            method: 'POST',
            headers: {
                'Authorization': `Basic ${basicAuth}`,
                'Content-Type': 'application/x-www-form-urlencoded',
                'Accept': 'application/json'
            },
            body: new URLSearchParams({
                grant_type: 'authorization_code',
                code: code
            })
        });

        const tokenData = await tokenRes.json();
        console.log("[BLING TOKEN RESPONSE]:", tokenData);

        if (tokenData.access_token) {
            bling.accessToken = tokenData.access_token;
            bling.refreshToken = tokenData.refresh_token;
            bling.expiresAt = Date.now() + (tokenData.expires_in * 1000);
            bling.status = 'Conectado';
            latestBlingCredentials = { ...bling };

            db.integrationLogs = db.integrationLogs || [];
            db.integrationLogs.push({
                id: Date.now().toString(),
                date: new Date().toISOString(),
                type: 'success',
                message: "Bling ERP conectado com sucesso via OAuth 2.0!"
            });

            if (sysCol) {
                await sysCol.updateOne({ _id: 'main' }, { $set: { 'credentials.bling': latestBlingCredentials } });
            }
            await saveDb(db);
            console.log("[BLING] Sucesso! Conta conectada e salva no MongoDB.");
            // Dispara sincronização imediata de pedidos em background após reconectar
            syncBlingOrdersCore().catch(err => console.error("[BLING AUTO-SYNC APÓS OAUTH]:", err.message));

            // Redireciona de volta para a plataforma com aviso de sucesso
            return res.send(`
                <html>
                <body style="background:#09090b;color:#fff;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;">
                    <div style="background:#18181b;padding:40px;border-radius:16px;border:1px solid #27272a;text-align:center;max-width:400px;">
                        <h2 style="color:#22c55e;margin-top:0;">🎉 Bling Conectado!</h2>
                        <p style="color:#a1a1aa;font-size:14px;">Sua conta do Bling ERP foi conectada com sucesso ao Printou Sales Hub.</p>
                        <p style="color:#71717a;font-size:12px;">Redirecionando de volta ao painel...</p>
                        <script>
                            setTimeout(() => { window.location.href = '/'; }, 2000);
                        </script>
                    </div>
                </body>
                </html>
            `);
        } else {
            console.error("[BLING] Resposta inesperada ao obter token:", tokenData);
            return res.status(500).send(`Erro ao obter token do Bling: ${JSON.stringify(tokenData)}`);
        }
    } catch (err) {
        console.error("[BLING] Erro fatal no callback:", err);
        res.status(500).send(`Erro ao processar callback do Bling: ${err.message}`);
    }
});

let blingSyncPromise = null;

// Função central de sincronização de pedidos do Bling (usada pelo Endpoint e pelo Auto-Sync)
async function syncBlingOrdersCore() {
    if (blingSyncPromise) {
        console.log("[BLING SYNC] Sincronização já em andamento, aguardando conclusão...");
        return await blingSyncPromise;
    }
    blingSyncPromise = (async () => {
    try {
    console.log("[BLING SYNC] Iniciando sincronização de pedidos...");
    const accessToken = await getBlingValidAccessToken();
    const fetch = globalThis.fetch;

    // Busca os últimos 100 pedidos no Bling (criterio=1: mais recentes primeiro)
    const blingRes = await fetch('https://api.bling.com.br/Api/v3/pedidos/vendas?limite=100&criterio=1', {
            method: 'GET',
            headers: {
                'Authorization': `Bearer ${accessToken}`,
                'Accept': 'application/json'
            }
        });

        const blingData = await blingRes.json();
        if (blingData.error) {
            throw new Error("Erro na API do Bling: " + JSON.stringify(blingData.error));
        }

        const orders = blingData.data || [];
        console.log(`[BLING SYNC] ${orders.length} pedidos encontrados no Bling.`);

        const db = await readDb();
        db.sales = db.sales || [];
        let newSalesCount = 0;
        let updatedCount = 0;

        const mapBlingSituacao = (sit) => {
            const sid = Number(sit?.id);
            const sval = sit?.valor;
            const svalStr = String(sval ?? '').toLowerCase();
            if (sid === 12 || Number(sval) === 2 || svalStr.includes('cancel')) return 'Cancelado';
            if (sid === 9 || Number(sval) === 1 || svalStr.includes('atendido') || svalStr.includes('conclu')) return 'Entregue';
            return 'Pago';
        };

        const fetchBlingOrderDetail = async (orderIdStr) => {
            let detailRes = await fetch(`https://api.bling.com.br/Api/v3/pedidos/vendas/${orderIdStr}`, {
                method: 'GET',
                headers: {
                    'Authorization': `Bearer ${accessToken}`,
                    'Accept': 'application/json'
                }
            });
            if (detailRes.status === 429) {
                await new Promise(r => setTimeout(r, 1200));
                detailRes = await fetch(`https://api.bling.com.br/Api/v3/pedidos/vendas/${orderIdStr}`, {
                    method: 'GET',
                    headers: {
                        'Authorization': `Bearer ${accessToken}`,
                        'Accept': 'application/json'
                    }
                });
            }
            if (!detailRes.ok) return null;
            const json = await detailRes.json();
            return json?.data || null;
        };

        let detailFetchCount = 0;

        for (const order of orders) {
            const externalId = String(order.numeroLoja || order.numero || order.id);
            const orderIdStr = String(order.id);

            // Identificação inteligente do canal
            let channelId = 'site';
            const rawLoja = String(order.loja?.id || '');
            const rawObs = String(order.observacoes || '').toLowerCase();
            const rawNum = String(order.numeroLoja || '');

            // Ignora a antiga Shopee 01 (desativada)
            if (rawLoja === '206313390') continue;

            if (rawLoja === '206269479' || rawObs.includes('tiktok') || rawNum.startsWith('57') || rawNum.startsWith('58') || /^5\d{15,}/.test(rawNum) || rawLoja.includes('tiktok')) {
                channelId = 'tiktok';
            } else if (rawLoja === '206264816' || rawLoja === '206342497' || rawObs.includes('mercado') || rawObs.includes('meli') || rawNum.startsWith('2000') || rawNum.startsWith('MLB') || rawLoja.includes('ml')) {
                channelId = 'ml1';
            } else if (rawLoja === '206385014' || rawLoja.includes('shopee') || rawObs.includes('shopee') || (/^2[5-9][01]\d[0-3]\d[A-Z0-9]{7,9}$/i.test(rawNum) && /[A-Z]/i.test(rawNum)) || (rawLoja && rawLoja !== '0' && rawLoja !== '206269479' && rawLoja !== '206264816' && rawLoja !== '206342497')) {
                channelId = 'shopee';
            }

            // Mapeamento correto de status do Bling API v3 (id=12/valor=2 Cancelado, id=9/valor=1 Atendido)
            const saleStatus = mapBlingSituacao(order.situacao);

            const isMLOrder = rawLoja === '206264816' || rawLoja === '206342497' || rawObs.includes('mercado') || rawObs.includes('meli') || rawNum.startsWith('2000') || rawNum.startsWith('MLB') || rawLoja.includes('ml');

            // Busca de venda existente de forma abrangente (evitando duplicatas)
            let existingSale = db.sales.find(s => 
                s.id === orderIdStr || 
                s.externalId === externalId || 
                s.id === externalId ||
                s.blingOrderId === orderIdStr ||
                (s.packId && s.packId === externalId)
            );

            // Para pedidos do Mercado Livre, NUNCA criamos duplicata — mas enriquecemos com taxas reais + frete real do Bling!
            if (isMLOrder) {
                if (!existingSale) {
                    existingSale = db.sales.find(s => {
                        if (s.channelId !== 'ml1' && s.channelId !== 'ml2') return false;
                        const d1 = new Date(s.date).getTime();
                        const d2 = new Date(order.data).getTime();
                        if (Math.abs(d1 - d2) > 72 * 3600 * 1000) return false;
                        return Math.abs(s.grossValue - (parseFloat(order.total) || 0)) < 0.05;
                    });
                }

                if (existingSale) {
                    let mlChanged = false;
                    if (!existingSale.notes && order.contato?.nome) {
                        existingSale.notes = `Cliente: ${order.contato.nome} | Pedido Bling: #${order.numero}`;
                        mlChanged = true;
                    }
                    if (existingSale.blingOrderId !== orderIdStr) {
                        existingSale.blingOrderId = orderIdStr;
                        existingSale.blingNumero = order.numero;
                        existingSale.packId = externalId;
                        mlChanged = true;
                    }
                    if (existingSale.status !== saleStatus) {
                        existingSale.status = saleStatus;
                        mlChanged = true;
                    }
                    // Enriquecer venda do ML com taxa real (taxaComissao) e frete real (custoFrete) importados pelo Bling
                    if (!existingSale.blingFeeSynced && detailFetchCount < 45) {
                        try {
                            const detailObj = await fetchBlingOrderDetail(orderIdStr);
                            detailFetchCount++;
                            if (detailObj) {
                                const realFee = parseFloat(detailObj.taxas?.taxaComissao) || 0;
                                const realShip = parseFloat(detailObj.taxas?.custoFrete) || 0;
                                if (realFee > 0) existingSale.blingFee = parseFloat(realFee.toFixed(2));
                                if (realShip > 0) {
                                    existingSale.blingShipping = parseFloat(realShip.toFixed(2));
                                    existingSale.shipping = parseFloat(realShip.toFixed(2));
                                }
                                if (detailObj.parcelas?.[0]?.dataVencimento) {
                                    existingSale.blingDueDate = detailObj.parcelas[0].dataVencimento;
                                }
                                existingSale.blingFeeSynced = true;
                                mlChanged = true;
                            }
                            await new Promise(r => setTimeout(r, 380));
                        } catch (e) {
                            console.error("[BLING SYNC ML TAXAS]", e.message);
                        }
                    }
                    if (mlChanged) updatedCount++;
                }
                // Mercado Livre já é gerenciado pelo poller do ML em tempo real. Nunca duplicar!
                continue;
            }

            if (!existingSale) {
                // Buscar detalhes dos itens e taxas reais do pedido no Bling
                let itemDesc = '';
                let itemSku = '';
                let itemQty = 1;
                let orderItems = [];
                let blingFee = 0;
                let blingShipping = 0;
                let blingDueDate = null;
                let blingTotalProdutos = parseFloat(order.totalProdutos) || 0;
                let blingRawDiscount = parseFloat(order.desconto?.valor) || 0;

                try {
                    const detailObj = await fetchBlingOrderDetail(orderIdStr);
                    detailFetchCount++;
                    if (detailObj) {
                        const interCnpj = String(detailObj.intermediador?.cnpj || '').replace(/\D/g, '');
                        if (interCnpj === '35635824000112') {
                            channelId = 'shopee';
                        } else if (interCnpj === '27415911000136') {
                            channelId = 'tiktok';
                        }
                        blingFee = parseFloat(detailObj.taxas?.taxaComissao) || 0;
                        blingShipping = parseFloat(detailObj.taxas?.custoFrete) || 0;
                        blingDueDate = detailObj.parcelas?.[0]?.dataVencimento || null;
                        blingTotalProdutos = parseFloat(detailObj.totalProdutos) || blingTotalProdutos;
                        blingRawDiscount = parseFloat(detailObj.desconto?.valor) || blingRawDiscount;
                        orderItems = Array.isArray(detailObj.itens) ? detailObj.itens : [];
                        if (orderItems.length > 0) {
                            const firstItem = orderItems[0];
                            itemSku = String(firstItem.codigo || '').trim().toUpperCase();
                            itemQty = orderItems.reduce((sum, it) => sum + (parseInt(it.quantidade) || 1), 0) || 1;
                            if (orderItems.length === 1) {
                                itemDesc = firstItem.descricao || '';
                            } else {
                                itemDesc = orderItems.map(it => {
                                    const q = parseInt(it.quantidade) || 1;
                                    return q > 1 ? `${q}x ${it.descricao || it.codigo}` : (it.descricao || it.codigo);
                                }).join(' + ');
                            }
                        }
                    }
                    await new Promise(r => setTimeout(r, 400));
                } catch(e) {
                    console.error("[BLING SYNC] Erro ao buscar itens do pedido:", e.message);
                }

                // Helper para localizar produto no catálogo por SKU (incluindo espelhos -SH) ou Descrição
                const resolveCatalogProduct = (sku, desc) => {
                    let found = null;
                    const rawSku = String(sku || '').trim();
                    const cleanSku = rawSku.replace(/-SH$/i, '');
                    if (cleanSku) {
                        const matchSku = (p) => (
                            p.id === cleanSku || p.sku === cleanSku ||
                            p.id === rawSku || p.sku === rawSku ||
                            (p.externalIds && (p.externalIds.includes(cleanSku) || p.externalIds.includes(rawSku)))
                        );
                        found = db.products.find(p => matchSku(p) && (p.stock > 0))
                            || db.products.find(p => matchSku(p));
                    }
                    if (!found && desc) {
                        found = db.products.find(p =>
                            p.name && p.name.toLowerCase() === desc.toLowerCase() && (p.stock > 0)
                        ) || db.products.find(p =>
                            p.name && p.name.toLowerCase().includes(desc.slice(0, 25).toLowerCase())
                        );
                    }
                    return found;
                };

                let matchedProd = resolveCatalogProduct(itemSku, orderItems[0]?.descricao || itemDesc);

                if (!matchedProd && (orderItems[0]?.descricao || itemDesc)) {
                    const baseDesc = orderItems[0]?.descricao || itemDesc;
                    const isPartOrResale = /\b(placa\s+base|hotend|bico|mesa\s+impressora|pei\b|etiquetas\s+tag|nfc213|\bnfc\b)\b/i.test(baseDesc);
                    const is3d = !isRealFilamentName(baseDesc) && !isPartOrResale;
                    matchedProd = {
                        id: itemSku || ('ITEM-' + Date.now().toString().slice(-6)),
                        name: baseDesc,
                        type: is3d ? '3d' : 'resale',
                        acquisitionCost: is3d ? 3.50 : 74.00,
                        price: (parseFloat(order.total) || 0) / (itemQty || 1),
                        stock: 0,
                        alertThreshold: is3d ? 0 : 2,
                        supplierId: is3d ? 'Produção Própria 3D' : 'Bling ERP'
                    };
                    db.products.push(matchedProd);
                }

                // Baixa automática de estoque no Hub para CADA item do pedido (vendas válidas não canceladas)
                // NOTA: Mercado Livre é 100% SOMENTE LEITURA — nunca enviar PUT para o ML aqui!
                if (saleStatus !== 'Cancelado') {
                    const itemsToDeduct = orderItems.length > 0
                        ? orderItems.map(it => ({
                            prod: resolveCatalogProduct(String(it.codigo || '').trim(), it.descricao || '') || matchedProd,
                            qty: parseInt(it.quantidade) || 1
                        }))
                        : [{ prod: matchedProd, qty: itemQty }];

                    for (const entry of itemsToDeduct) {
                        const targetProd = entry.prod;
                        const deductQty = entry.qty;
                        if (!targetProd) continue;

                        // Produtos 3D sob encomenda NÃO contabilizam estoque no Hub (somente a venda!)
                        // E se estiver marcado como alwaysInStock3d, repõe automaticamente para 99 un no Bling (Shopee/TikTok)!
                        if (is3dPrintedProduct(targetProd)) {
                            targetProd.stock = 0;
                            if (targetProd.alwaysInStock3d && (targetProd.blingId || (targetProd.blingIds && targetProd.blingIds.length > 0)) && !isRealFilamentName(targetProd.name)) {
                                syncStockToBling(targetProd, THREED_ALWAYS_IN_STOCK_QTY, accessToken, `BLING-ORDER-3D-REFILL-${channelId.toUpperCase()}`).catch(() => {});
                            }
                            continue;
                        }

                        if (targetProd.stock !== undefined && targetProd.stock > 0) {
                            const oldStock = targetProd.stock;
                            targetProd.stock = Math.max(0, targetProd.stock - deductQty);
                            if (oldStock !== targetProd.stock) {
                                db.integrationLogs = db.integrationLogs || [];
                                db.integrationLogs.push({
                                    id: `log_bling_stock_${Date.now()}_${Math.random().toString().slice(-3)}`,
                                    timestamp: new Date().toLocaleTimeString('pt-BR'),
                                    type: 'info',
                                    message: `📦 [${channelId.toUpperCase()}] Estoque atualizado: -${deductQty} un de "${targetProd.name}" (Restam ${targetProd.stock} un).`
                                });
                                // Propaga novo saldo para todos os blingIds (incluindo espelho -SH da Shopee 02 e variação do TikTok)
                                syncStockToBling(targetProd, targetProd.stock, accessToken, `BLING-ORDER-${channelId.toUpperCase()}`).catch(() => {});
                            }
                        }
                    }
                }

                const orderTotalVal = parseFloat(order.total) || 0;
                const safeTotalProdutos = blingTotalProdutos > 0 ? blingTotalProdutos : orderTotalVal;
                // No TikTok Shop, order.total é o valor pago pelo cliente após cupons subsidiados pela plataforma TikTok.
                // O vendedor recebe sobre totalProdutos (valor real de venda dos itens), sem abater o cupom do TikTok!
                const isTiktokOrder = channelId === 'tiktok';
                const grossValToStore = isTiktokOrder ? safeTotalProdutos : orderTotalVal;
                // Evita descontar o cupom DUAS VEZES quando order.total já vem líquido do desconto (ou quando é cupom subsidiado do TikTok)
                const alreadyDiscountedInTotal = blingRawDiscount > 0 && blingTotalProdutos > 0 && Math.abs((blingTotalProdutos - blingRawDiscount) - orderTotalVal) < 0.05;
                const effectiveDiscount = (isTiktokOrder || alreadyDiscountedInTotal) ? 0 : blingRawDiscount;

                const shippingVal = (!isTiktokOrder && blingShipping > 0)
                    ? parseFloat(blingShipping.toFixed(2))
                    : ((channelId === 'tiktok' || channelId === 'shopee') ? 0 : (parseFloat(order.transporte?.frete) || 0));
                const isFilamentOrder = (matchedProd && matchedProd.type === 'resale') ||
                    /filamento|\bpla\b|petg|\babs\b|\btpu\b|\basa\b|elegoo|fusionx|soleyin/i.test(`${itemDesc || ''} ${matchedProd?.name || ''}`);

                const newSale = {
                    id: orderIdStr,
                    externalId: externalId,
                    blingOrderId: orderIdStr,
                    blingNumero: order.numero,
                    date: (() => {
                        const now = new Date();
                        if (!order.data) return now.toISOString();
                        const rawDateStr = String(order.data).trim();
                        if (rawDateStr.length > 10) return new Date(rawDateStr).toISOString();
                        const todayBrt = now.toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
                        if (rawDateStr === todayBrt) {
                            return now.toISOString();
                        }
                        const timeBrt = now.toLocaleTimeString('en-GB', { timeZone: 'America/Sao_Paulo', hour12: false });
                        return new Date(`${rawDateStr}T${timeBrt}-03:00`).toISOString();
                    })(),
                    channelId: channelId,
                    productId: matchedProd ? matchedProd.id : ((db.products && db.products.length > 0) ? db.products[0].id : 'bling_item'),
                    quantity: itemQty,
                    grossValue: parseFloat(grossValToStore.toFixed(2)),
                    customerPaidValue: parseFloat(orderTotalVal.toFixed(2)),
                    tiktokTotalProdutosSynced: isTiktokOrder,
                    discount: effectiveDiscount,
                    shipping: shippingVal,
                    // No TikTok Shop, deixamos blingFee=0 para o Hub aplicar a regra exata (6% + R$ 6 + 8% afiliado) sobre totalProdutos
                    blingFee: (!isTiktokOrder && blingFee > 0) ? parseFloat(blingFee.toFixed(2)) : 0,
                    blingShipping: (!isTiktokOrder && blingShipping > 0) ? parseFloat(blingShipping.toFixed(2)) : 0,
                    blingFeeSynced: true,
                    blingDueDate: blingDueDate,
                    isAffiliate: channelId === 'tiktok' ? isFilamentOrder : false,
                    affiliateRate: (channelId === 'tiktok' && isFilamentOrder) ? 8 : 0,
                    status: saleStatus,
                    notes: `Cliente: ${order.contato?.nome || 'Cliente Bling'} | Item: ${itemDesc || 'Item Bling'} | Pedido Bling: #${order.numero}`
                };
                db.sales.unshift(newSale);
                newSalesCount++;
            } else {
                // Atualiza status, canal e valores reais (especialmente TikTok totalProdutos)
                let chg = false;
                if (existingSale.status !== saleStatus) {
                    existingSale.status = saleStatus;
                    chg = true;
                }
                if (existingSale.channelId !== channelId) {
                    existingSale.channelId = channelId;
                    chg = true;
                }
                if (channelId === 'tiktok') {
                    const tpList = parseFloat(order.totalProdutos) || 0;
                    const totList = parseFloat(order.total) || 0;
                    if (tpList > 0 && (Math.abs((parseFloat(existingSale.grossValue) || 0) - tpList) > 0.01 || !existingSale.tiktokTotalProdutosSynced)) {
                        existingSale.grossValue = parseFloat(tpList.toFixed(2));
                        existingSale.customerPaidValue = parseFloat(totList.toFixed(2));
                        existingSale.tiktokTotalProdutosSynced = true;
                        chg = true;
                    }
                    if (parseFloat(existingSale.discount) > 0) {
                        existingSale.discount = 0;
                        chg = true;
                    }
                    if (parseFloat(existingSale.shipping) > 0) {
                        existingSale.shipping = 0;
                        chg = true;
                    }
                    if (parseFloat(existingSale.blingFee) > 0) {
                        existingSale.blingFee = 0;
                        chg = true;
                    }
                    existingSale.blingFeeSynced = true;
                }
                if (!existingSale.blingFeeSynced && detailFetchCount < 45) {
                    try {
                        const detailObj = await fetchBlingOrderDetail(orderIdStr);
                        detailFetchCount++;
                        if (detailObj) {
                            const realFee = parseFloat(detailObj.taxas?.taxaComissao) || 0;
                            const realShip = parseFloat(detailObj.taxas?.custoFrete) || 0;
                            if (realFee > 0) existingSale.blingFee = parseFloat(realFee.toFixed(2));
                            if (realShip > 0) {
                                existingSale.blingShipping = parseFloat(realShip.toFixed(2));
                                existingSale.shipping = parseFloat(realShip.toFixed(2));
                            }
                            if (detailObj.parcelas?.[0]?.dataVencimento) {
                                existingSale.blingDueDate = detailObj.parcelas[0].dataVencimento;
                            }
                            const tp = parseFloat(detailObj.totalProdutos) || 0;
                            const rd = parseFloat(detailObj.desconto?.valor) || 0;
                            const tot = parseFloat(detailObj.total) || existingSale.grossValue || 0;
                            if (rd > 0 && tp > 0 && Math.abs((tp - rd) - tot) < 0.05 && parseFloat(existingSale.discount) > 0) {
                                existingSale.discount = 0;
                            }
                            existingSale.blingFeeSynced = true;
                            chg = true;
                        }
                        await new Promise(r => setTimeout(r, 380));
                    } catch {}
                }
                if (chg) updatedCount++;
            }
        }

        // Sincronizar saldo real de estoque de filamentos tendo o MERCADO LIVRE como fonte da verdade (com fallback 403!)
        let stockSyncedCount = 0;
        if (!global.lastMlStockSyncAt || (Date.now() - global.lastMlStockSyncAt > 10 * 60 * 1000)) {
            try {
                const mlToken = await getValidAccessToken('mercadolivre', db);
                if (mlToken) {
                    const allMlbIds = new Set();
                    for (const p of (db.products || [])) {
                        if (is3dPrintedProduct(p) || !isRealFilamentName(p.name)) continue;
                        [p.id, p.sku, ...(p.externalIds || [])].forEach(id => {
                            if (String(id || '').startsWith('MLB')) allMlbIds.add(String(id).trim());
                        });
                    }
                    const idArr = Array.from(allMlbIds);
                    const mlMap = new Map();
                    for (let i = 0; i < idArr.length; i += 20) {
                        const batch = idArr.slice(i, i + 20);
                        const r = await fetch(`https://api.mercadolibre.com/items?ids=${batch.join(',')}&attributes=id,title,available_quantity,status`, {
                            headers: { 'Authorization': `Bearer ${mlToken}` }
                        });
                        if (r.ok) {
                            const d = await r.json();
                            for (const x of d) {
                                if (x.code === 200 && x.body) mlMap.set(x.body.id, x.body);
                            }
                        } else {
                            for (const singleId of batch) {
                                try {
                                    const sr = await fetch(`https://api.mercadolibre.com/items/${singleId}?attributes=id,title,available_quantity,status`, {
                                        headers: { 'Authorization': `Bearer ${mlToken}` }
                                    });
                                    if (sr.ok) {
                                        const sd = await sr.json();
                                        if (sd && sd.id) mlMap.set(sd.id, sd);
                                    }
                                } catch {}
                            }
                        }
                    }
                    for (const hp of (db.products || [])) {
                        if (is3dPrintedProduct(hp)) {
                            if (hp.stock !== 0) { hp.stock = 0; stockSyncedCount++; }
                            continue;
                        }
                        if (!isRealFilamentName(hp.name)) {
                            if (hp.stock === undefined || hp.stock === null) { hp.stock = 0; stockSyncedCount++; }
                            continue;
                        }
                        const cIds = [hp.id, hp.sku, ...(hp.externalIds || [])].filter(id => String(id || '').startsWith('MLB'));
                        const activeMatches = cIds.map(id => mlMap.get(id)).filter(it => it && it.status === 'active');
                        let targetSt = hp.stock || 0;
                        if (activeMatches.length > 0) {
                            const prim = activeMatches.find(it => it.id === hp.sku || it.id === hp.id);
                            targetSt = prim ? (parseInt(prim.available_quantity) || 0) : Math.min(...activeMatches.map(it => parseInt(it.available_quantity) || 0));
                        } else if (cIds.some(id => mlMap.has(id))) {
                            targetSt = 0;
                        }
                        if (hp.stock !== targetSt) {
                            hp.stock = targetSt;
                            stockSyncedCount++;
                        }
                    }
                    global.lastMlStockSyncAt = Date.now();
                }
            } catch (stockErr) {
                console.error("[ML STOCK SYNC] Erro ao alinhar estoque pelo Mercado Livre:", stockErr.message);
            }
        }
        if (newSalesCount > 0 || updatedCount > 0 || stockSyncedCount > 0) {
            db.integrationLogs = db.integrationLogs || [];
            if (newSalesCount > 0 || updatedCount > 0) {
                db.integrationLogs.push({
                    id: Date.now().toString(),
                    date: new Date().toISOString(),
                    type: 'info',
                    message: `Sincronização do Bling concluída: ${newSalesCount} novas vendas importadas, ${updatedCount} atualizadas, ${stockSyncedCount} estoques alinhados (Total de ${orders.length} pedidos no Bling).`
                });
            }
            await saveDb(db, ['sales', 'products', 'filaments', 'integrationLogs']);
        }
        console.log(`[BLING SYNC] Concluído! ${newSalesCount} novas vendas adicionadas.`);

        
        return {
            success: true,
            newSalesCount,
            updatedCount,
            totalFound: orders.length,
            message: `Sincronização concluída: ${newSalesCount} novas vendas importadas do Bling!`
        };
    } catch (err) {
        console.error("[BLING SYNC ERROR]:", err);
        throw err;
    } finally {
        blingSyncPromise = null;
    }
    })();
    return await blingSyncPromise;
}

// Sincronização Financeira (Contas a Pagar -> Despesas & Contas a Receber -> Fluxo de Caixa) do Bling ERP -> Hub
async function syncBlingFinancialAccounts() {
    try {
        const accessToken = await getBlingValidAccessToken();
        if (!accessToken) return { success: false, reason: 'no_token' };

        const db = await readDb();
        db.expenses = db.expenses || [];
        let expensesImported = 0;
        let expensesUpdated = 0;
        let receivablesCount = 0;
        let needsFinanceScope = false;

        // 1. Contas a Pagar -> db.expenses (últimos 60 dias e próximos 60 dias)
        const now = new Date();
        const dIni = new Date(now.getTime() - 60 * 86400000).toISOString().slice(0, 10);
        const dFim = new Date(now.getTime() + 60 * 86400000).toISOString().slice(0, 10);

        const pagarRes = await fetch(`https://api.bling.com.br/Api/v3/contas/pagar?limite=100&dataInicial=${dIni}&dataFinal=${dFim}`, {
            headers: { 'Authorization': `Bearer ${accessToken}`, 'Accept': 'application/json' }
        });
        if (pagarRes.status === 403) {
            needsFinanceScope = true;
        } else if (pagarRes.ok) {
            const pagarData = await pagarRes.json();
            const closedMonths = (db.monthlyClosings || []).map(c => c.month);
            for (const c of (pagarData.data || [])) {
                const bid = String(c.id);
                const venc = String(c.vencimento || c.dataEmissao || now.toISOString().slice(0, 10)).slice(0, 10);
                const comp = venc.slice(0, 7);
                if (closedMonths.includes(comp)) continue; // Nunca altera mês já fechado!
                // situacao Bling: 1=Em aberto, 2=Pago, 3=Parcialmente pago, 4=Devolvido, 5=Cancelado
                if (Number(c.situacao) === 5) continue;
                const status = Number(c.situacao) === 2 ? 'Pago' : 'Pendente';
                const val = parseFloat(c.valor) || 0;
                const desc = (c.historico || c.contato?.nome || `Conta Bling #${bid}`).trim();

                const existing = db.expenses.find(e => String(e.blingContaPagarId) === bid);
                if (!existing) {
                    db.expenses.unshift({
                        id: `bling_cp_${bid}`,
                        blingContaPagarId: bid,
                        description: desc,
                        category: /filamento|fornecedor|compra|estoque/i.test(desc) ? 'Matéria-Prima' : 'Operacional / Bling',
                        value: parseFloat(val.toFixed(2)),
                        dueDate: venc,
                        competency: comp,
                        status
                    });
                    expensesImported++;
                } else if (existing.status !== status || Math.abs((existing.value || 0) - val) > 0.01) {
                    existing.status = status;
                    existing.value = parseFloat(val.toFixed(2));
                    existing.dueDate = venc;
                    expensesUpdated++;
                }
            }
        }

        await new Promise(r => setTimeout(r, 400));

        // 2. Contas a Receber -> db.blingReceivables (previsão de entradas dos marketplaces)
        const receberRes = await fetch(`https://api.bling.com.br/Api/v3/contas/receber?limite=100&dataInicial=${dIni}&dataFinal=${dFim}`, {
            headers: { 'Authorization': `Bearer ${accessToken}`, 'Accept': 'application/json' }
        });
        if (receberRes.status === 403) {
            needsFinanceScope = true;
        } else if (receberRes.ok) {
            const receberData = await receberRes.json();
            const list = (receberData.data || []).filter(c => Number(c.situacao) !== 5);
            db.blingReceivables = list.map(c => ({
                id: String(c.id),
                vencimento: String(c.vencimento || '').slice(0, 10),
                valor: parseFloat(c.valor) || 0,
                situacao: Number(c.situacao) === 2 ? 'Recebido' : 'A Receber',
                historico: c.historico || c.contato?.nome || '',
                formaPagamentoId: c.formaPagamento?.id || null
            }));
            receivablesCount = db.blingReceivables.length;
        }

        if (expensesImported > 0 || expensesUpdated > 0 || receivablesCount > 0) {
            db.blingFinanceLastSyncAt = new Date().toISOString();
            await saveDb(db, ['expenses', 'blingReceivables', 'blingFinanceLastSyncAt']);
        }

        return {
            success: !needsFinanceScope,
            needsFinanceScope,
            expensesImported,
            expensesUpdated,
            receivablesCount
        };
    } catch (err) {
        console.error('[BLING FINANCE SYNC ERROR]:', err.message);
        return { success: false, error: err.message };
    }
}

// Endpoint para Sincronizar Pedidos do Bling em tempo real
app.post('/api/bling/sync-orders', async (req, res) => {
    try {
        const result = await syncBlingOrdersCore();
        const fin = await syncBlingFinancialAccounts().catch(() => null);
        res.json({ ...result, finance: fin });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Endpoint dedicado para sincronização financeira Bling -> Hub (Contas a Pagar & Contas a Receber)
app.post('/api/bling/sync-finance', async (req, res) => {
    try {
        const result = await syncBlingFinancialAccounts();
        res.json(result);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Webhook em tempo real do Bling ERP (recebe notificações instantâneas de novos pedidos e atualizações)
app.post('/api/webhooks/bling', async (req, res) => {
    // Responde 200 OK imediatamente para não dar timeout no Bling
    res.status(200).json({ success: true, received: true });

    try {
        console.log('=========================================');
        console.log('⚡ [BLING WEBHOOK] NOTIFICAÇÃO EM TEMPO REAL RECEBIDA');
        console.log('Body:', JSON.stringify(req.body));
        await syncBlingOrdersCore();
    } catch (err) {
        console.error('[BLING WEBHOOK ERROR]', err.message);
    }
});

app.get('/api/webhooks/bling', (req, res) => {
    res.send('Webhook do Bling ativo e pronto para receber notificações em tempo real!');
});

// Endpoint para consultar status do Bling

// Endpoint para sincronizar Catálogo de Produtos e Custos com o Bling ERP
app.post('/api/bling/sync-products', async (req, res) => {
    try {
        console.log("[BLING SYNC PRODUCTS] Iniciando sincronização de catálogo e custos do Bling...");
        const accessToken = await getBlingValidAccessToken();
        const fetch = globalThis.fetch;

        let page = 1;
        let allBlingProducts = [];
        let hasMore = true;

        while (hasMore && page <= 12) {
            const bRes = await fetch(`https://api.bling.com.br/Api/v3/produtos?pagina=${page}&limite=100`, {
                method: 'GET',
                headers: {
                    'Authorization': `Bearer ${accessToken}`,
                    'Accept': 'application/json'
                }
            });

            if (!bRes.ok) {
                console.error("[BLING SYNC PRODUCTS] Erro HTTP:", bRes.status);
                break;
            }

            const data = await bRes.json();
            const list = data.data || [];
            allBlingProducts.push(...list);

            if (list.length < 100) hasMore = false;
            else {
                page++;
                await new Promise(r => setTimeout(r, 380));
            }
        }

        console.log(`[BLING SYNC PRODUCTS] ${allBlingProducts.length} produtos obtidos do Bling.`);

        const db = await readDb();
        const mlToken = await getValidAccessToken('mercadolivre', db).catch(() => null);
        db.products = db.products || [];
        let updatedCount = 0;
        let newCount = 0;

        for (const bp of allBlingProducts) {
            const blingSku = String(bp.codigo || '').trim().toUpperCase();
            const blingId = String(bp.id);
            const blingName = String(bp.nome || '').trim();
            const cost = parseFloat(bp.precoCusto) || parseFloat(bp.fornecedor?.precoCusto) || parseFloat(bp.fornecedor?.precoCompra) || 0;
            const price = parseFloat(bp.preco) || 0;
            const stock = Math.max(0, parseInt(bp.estoque?.saldoFisicoTotal ?? bp.estoque?.saldoVirtualTotal ?? 0) || 0);

            let existing = db.products.find(p => 
                (blingSku && String(p.id).toUpperCase() === blingSku) ||
                (blingSku && String(p.sku || '').toUpperCase() === blingSku) ||
                (blingSku && p.externalIds && p.externalIds.some(e => String(e).toUpperCase() === blingSku)) ||
                (String(p.id) === blingId) ||
                (p.name && blingName && p.name.toLowerCase() === blingName.toLowerCase())
            );

            if (existing) {
                let changed = false;
                if (cost > 0 && (!existing.acquisitionCost || existing.acquisitionCost === 0)) {
                    existing.acquisitionCost = cost;
                    changed = true;
                }
                // Produtos 3D sob encomenda NUNCA puxam estoque virtual do Bling para o Hub (sempre 0 no Hub!)
                if (is3dPrintedProduct(existing)) {
                    if (existing.stock !== 0) {
                        existing.stock = 0;
                        changed = true;
                    }
                } else if (stock > 0 && existing.stock !== stock) {
                    existing.stock = stock;
                    changed = true;
                    // Mercado Livre é 100% somente leitura — nunca enviar PUT para o ML a partir do Bling!
                }
                if (price > 0 && (!existing.price || existing.price === 0)) {
                    existing.price = price;
                    changed = true;
                }
                if (changed) updatedCount++;
            } else {
                const isFilOrPart = isRealFilamentName(blingName) || /placa\s+base|hotend|\bbico\b|pei\b/i.test(blingName);
                const newProd = {
                    id: blingSku || ('BLING-' + blingId),
                    name: blingName,
                    type: isFilOrPart ? 'resale' : '3d',
                    stock: isFilOrPart ? stock : 0,
                    acquisitionCost: cost,
                    price: price,
                    alertThreshold: isFilOrPart ? 3 : 0,
                    supplierId: isFilOrPart ? 'Bling ERP' : 'Produção Própria 3D',
                    image: bp.imagemURL || ''
                };
                db.products.push(newProd);
                newCount++;
            }
        }

        db.integrationLogs = db.integrationLogs || [];
        db.integrationLogs.push({
            id: Date.now().toString(),
            date: new Date().toISOString(),
            type: 'info',
            message: `Sincronização de catálogo com o Bling: ${allBlingProducts.length} produtos analisados, ${updatedCount} atualizados, ${newCount} novos adicionados.`
        });

        await saveDb(db);
        console.log(`[BLING SYNC PRODUCTS] Concluído! ${updatedCount} atualizados, ${newCount} adicionados.`);

        res.json({
            success: true,
            totalFound: allBlingProducts.length,
            updatedCount,
            newCount,
            message: `Catálogo sincronizado com o Bling com sucesso: ${updatedCount} itens atualizados e ${newCount} novos!`
        });

    } catch (err) {
        console.error("[BLING SYNC PRODUCTS ERROR]:", err);
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/bling/status', async (req, res) => {
    try {
        const db = await readDb();
        const bling = db.credentials?.bling || {};
        res.json({
            connected: !!(bling.accessToken && bling.status === 'Conectado'),
            status: bling.status || 'Pendente',
            clientId: bling.clientId || '63a2a2533ac106884f0781ab68a657a8d60a1143'
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// ==========================================
// WEEKLY AUDIT & EMAIL NOTIFICATIONS
// ==========================================
app.get('/api/reports/weekly-audit/status', async (req, res) => {
    try {
        const db = await readDb();
        const config = db.weeklyReportConfig || {
            enabled: true,
            dayOfWeek: 1,
            time: '09:00',
            recipients: ['carlosalex1974@gmail.com', 'fabi.meneghetti@gmail.com'],
            items: [1, 3, 4],
            smtp: { user: 'carlosalex1974@gmail.com', hasPass: false },
            lastSentAt: null
        };
        const hasPass = !!(config.smtp?.pass || process.env.SMTP_PASS || process.env.GMAIL_APP_PASSWORD);
        res.json({
            ...config,
            smtp: {
                ...config.smtp,
                hasPass,
                pass: undefined // do not expose
            }
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/reports/weekly-audit/config', async (req, res) => {
    try {
        const db = await readDb();
        const existing = db.weeklyReportConfig || {};
        const { enabled, recipients, items, smtpPass, smtpUser } = req.body;

        db.weeklyReportConfig = {
            ...existing,
            enabled: enabled !== undefined ? enabled : (existing.enabled ?? true),
            recipients: recipients || existing.recipients || ['carlosalex1974@gmail.com', 'fabi.meneghetti@gmail.com'],
            items: items || existing.items || [1, 3, 4],
            smtp: {
                ...(existing.smtp || {}),
                user: smtpUser || existing.smtp?.user || 'carlosalex1974@gmail.com',
                pass: smtpPass !== undefined && smtpPass !== '' ? smtpPass : (existing.smtp?.pass || '')
            }
        };

        await saveDb(db);
        res.json({ success: true, message: 'Configurações da conferência semanal salvas com sucesso!' });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.get('/api/reports/weekly-audit/preview', async (req, res) => {
    try {
        const db = await readDb();
        const recipients = db.weeklyReportConfig?.recipients || ['carlosalex1974@gmail.com', 'fabi.meneghetti@gmail.com'];
        const data = await generateWeeklyAuditData(db, getValidAccessToken);
        const html = buildWeeklyAuditHtml(data, recipients);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.send(html);
    } catch (e) {
        res.status(500).send('<h1>Erro ao gerar prévia: ' + e.message + '</h1>');
    }
});

app.post('/api/reports/weekly-audit/send-now', async (req, res) => {
    try {
        const db = await readDb();
        const result = await sendWeeklyAuditEmail(db, getValidAccessToken, saveDb, true);
        if (result.success) {
            res.json({ success: true, message: 'Conferência semanal enviada com sucesso por e-mail!', messageId: result.messageId });
        } else {
            res.status(400).json({ success: false, error: result.error, requiresCredentials: result.requiresCredentials });
        }
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Helper de Cron Semanal (Segunda-feira às 09:00 Horário de Brasília)
let lastWeeklyCheckMinute = -1;
function checkWeeklyReportSchedule(db) {
    try {
        const config = db.weeklyReportConfig;
        if (!config || !config.enabled) return;

        // Converter para fuso de São Paulo
        const now = new Date();
        const spString = now.toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' });
        const spDate = new Date(spString);

        const currentDay = spDate.getDay(); // 1 = Monday
        const currentHour = spDate.getHours();
        const currentMinute = spDate.getMinutes();

        // Evitar múltiplos disparos no mesmo minuto
        if (currentMinute === lastWeeklyCheckMinute) return;
        lastWeeklyCheckMinute = currentMinute;

        // Verificar se é Segunda-feira às 09:00
        const targetDay = config.dayOfWeek !== undefined ? config.dayOfWeek : 1;
        const targetHour = config.hour !== undefined ? config.hour : 9;
        const targetMinute = config.minute !== undefined ? config.minute : 0;

        if (currentDay === targetDay && currentHour === targetHour && currentMinute === targetMinute) {
            console.log('[CRON] ⏰ Disparando Conferência Semanal Programada (Segunda-feira 09:00)...');
            sendWeeklyAuditEmail(db, getValidAccessToken, saveDb, false).catch(err => {
                console.error('[CRON WEEKLY REPORT ERROR]:', err);
            });
        }
    } catch (e) {
        console.error('[CRON WEEKLY REPORT TICK ERROR]:', e);
    }
}

app.listen(PORT, () => {
    console.log(`\n======================================================`);
    console.log(`🚀 Printou Hub - Servidor Ativo!`);
    console.log(`   Endereço: http://localhost:${PORT}`);
    console.log(`   Webhook ML: http://localhost:${PORT}/api/webhooks/mercadolivre`);
    console.log(`   Dados salvos em: ${DB_FILE}`);
    console.log(`   🔄 Auto-Sync ML: ativo (a cada ${POLL_INTERVAL_MS / 1000}s)`);
    console.log(`======================================================\n`);

    // Primeira sincronização 10 segundos após iniciar
    setTimeout(() => {
        console.log('[AUTO-SYNC] Executando primeira sincronização e limpeza de fretes...');
        sanitizeMongoSalesOnStartup();
        pollMercadoLivreOrders();
        pollCancelledOrders();
        syncBlingOrdersCore().catch(e => {
            if (!e.message?.includes('não configuradas')) {
                console.error('[AUTO-SYNC BLING] Erro no startup:', e.message);
            }
        });
    }, 10000);

    // Checagem de agendamento de relatórios a cada 30 segundos
    setInterval(async () => {
        try {
            const currentDb = await readDb();
            checkWeeklyReportSchedule(currentDb);
        } catch (e) {}
    }, 30 * 1000);

    // Poller contínuo a cada 3 minutos
    setInterval(() => {
        pollMercadoLivreOrders();
    }, POLL_INTERVAL_MS);

    // Verifica cancelamentos a cada 10 minutos
    setInterval(() => {
        pollCancelledOrders();
    }, 10 * 60 * 1000);

    // Auto-Sync periódico do Bling (TikTok Shop / Shopee / ML Bling) a cada 3 minutos
    setInterval(() => {
        syncBlingOrdersCore().catch(e => {
            if (!e.message?.includes('não configuradas')) {
                console.error('[AUTO-SYNC BLING] Erro no poller:', e.message);
            }
        });
    }, POLL_INTERVAL_MS);
});




// Endpoint para puxar anúncio completo do Mercado Livre (fotos, descrição, peso, medidas 21x21x8cm e SKU MLB) e enviar pronto para o Bling / Shopee
app.post('/api/bling/prepare-shopee-item', async (req, res) => {
    try {
        const { productId } = req.body;
        if (!productId) return res.status(400).json({ error: 'ID do produto não informado.' });

        const db = await readDb();
        const prod = (db.products || []).find(p => p.id === productId || p.sku === productId || (p.externalIds && p.externalIds.includes(productId)));
        const mlbId = [productId, prod?.id, prod?.sku, ...(prod?.externalIds || [])].find(x => String(x || '').toUpperCase().startsWith('MLB'));
        if (!mlbId) {
            return res.status(400).json({ error: 'Este produto não possui um código MLB do Mercado Livre vinculado.' });
        }

        const mlToken = await getValidAccessToken('mercadolivre', db);
        const blingToken = await getBlingValidAccessToken();
        if (!mlToken || !blingToken) {
            return res.status(400).json({ error: 'Verifique se as conexões do Mercado Livre e do Bling estão ativas.' });
        }

        // 1. Buscar detalhes completos e descrição do anúncio no Mercado Livre
        const [itemRes, descRes] = await Promise.all([
            fetch(`https://api.mercadolibre.com/items/${mlbId}`, { headers: { 'Authorization': `Bearer ${mlToken}` } }),
            fetch(`https://api.mercadolibre.com/items/${mlbId}/description`, { headers: { 'Authorization': `Bearer ${mlToken}` } })
        ]);

        if (!itemRes.ok) {
            return res.status(400).json({ error: `Não foi possível ler o anúncio ${mlbId} no Mercado Livre.` });
        }
        const mlItem = await itemRes.json();
        const mlDescData = descRes.ok ? await descRes.json() : {};

        const skuCode = String(prod?.sku || mlItem.seller_custom_field || mlbId).trim().toUpperCase();
        const title = mlItem.title || prod?.name || skuCode;
        const price = parseFloat(mlItem.price) || parseFloat(prod?.price) || 119.99;
        const stock = prod?.stock !== undefined ? parseInt(prod.stock) : (parseInt(mlItem.available_quantity) || 0);
        const plainDesc = mlDescData.plain_text || mlDescData.text || title;
        const pictures = (mlItem.pictures || []).slice(0, 8).map(p => {
            const rawUrl = p.secure_url || p.url || '';
            return { link: rawUrl.replace(/\.webp$/i, '.jpg') };
        }).filter(p => p.link);

        const isFil = isRealFilamentName(title) && !is3dPrintedProduct(prod);
        const is3dItem = is3dPrintedProduct(prod) || (!isFil && !/placa\s+base|hotend|\bbico\b|pei\b/i.test(title));
        const blingTargetStock = is3dItem ? THREED_ALWAYS_IN_STOCK_QTY : stock;
        const tl = String(title || '').toLowerCase();
        const detectedBrand = is3dItem ? 'PrintouStudio3D'
            : tl.includes('elegoo') ? 'Elegoo'
            : (tl.includes('fusionx') || tl.includes('fusion x')) ? 'FusionX'
            : (tl.includes('bambu lab') || tl.includes('bamboo lab')) ? 'Bambu Lab'
            : (tl.includes('creality') || tl.includes('soleyin')) ? 'Creality'
            : (tl.includes('polymaker') || tl.includes('panchroma')) ? 'Polymaker'
            : tl.includes('sunlu') ? 'Sunlu'
            : 'Printou 3D';

        // 2. Verificar se o produto já existe no Bling pelo SKU
        const searchBlingRes = await fetch(`https://api.bling.com.br/Api/v3/produtos?codigo=${encodeURIComponent(skuCode)}`, {
            headers: { 'Authorization': `Bearer ${blingToken}`, 'Accept': 'application/json' }
        });
        const searchBlingData = searchBlingRes.ok ? await searchBlingRes.json() : { data: [] };
        const existingBlingId = searchBlingData.data?.[0]?.id || prod?.blingId;

        const blingPayload = {
            nome: title,
            codigo: skuCode,
            preco: price,
            tipo: 'P',
            situacao: 'A',
            formato: 'S',
            unidade: 'UN',
            marca: detectedBrand,
            pesoLiquido: isFil ? 1.0 : 0.15,
            pesoBruto: isFil ? 1.15 : 0.25,
            volumes: 1,
            itensPorCaixa: 1,
            descricaoCurta: plainDesc.slice(0, 1500),
            descricaoComplementar: plainDesc,
            dimensoes: {
                largura: isFil ? 21 : 18,
                altura: isFil ? 8 : 10,
                profundidade: isFil ? 21 : 18,
                unidadeMedida: 1
            },
            midia: pictures.length > 0 ? { imagens: { imagensURL: pictures, externas: pictures } } : undefined
        };

        // Somente filamentos recebem a categoria 14323573 + campos ANATEL; produtos 3D preservam ficha limpa!
        if (isFil) {
            blingPayload.categoria = { id: 14323573 };
            blingPayload.camposCustomizados = [
                { idCampoCustomizado: 14765729, valor: '370456047' },
                { idCampoCustomizado: 14765763, valor: '370456133' },
                { idCampoCustomizado: 14766227, valor: '370457151' },
                { idCampoCustomizado: 14765730, valor: '000000000000' },
                { idCampoCustomizado: 14765731, valor: 'PLA175' },
                { idCampoCustomizado: 14765732, valor: 'intelbras' },
                { idCampoCustomizado: 14766228, valor: '000000000000' },
                { idCampoCustomizado: 14766235, valor: 'PLA175' },
                { idCampoCustomizado: 14766237, valor: 'intelbras' }
            ];
        }

        let blingSaveRes;
        let finalBlingId = existingBlingId;
        if (existingBlingId) {
            blingSaveRes = await fetch(`https://api.bling.com.br/Api/v3/produtos/${existingBlingId}`, {
                method: 'PUT',
                headers: { 'Authorization': `Bearer ${blingToken}`, 'Content-Type': 'application/json' },
                body: JSON.stringify(blingPayload)
            });
        } else {
            blingSaveRes = await fetch('https://api.bling.com.br/Api/v3/produtos', {
                method: 'POST',
                headers: { 'Authorization': `Bearer ${blingToken}`, 'Content-Type': 'application/json' },
                body: JSON.stringify(blingPayload)
            });
            if (blingSaveRes.ok) {
                const createdData = await blingSaveRes.json();
                finalBlingId = createdData.data?.id;
            }
        }

        if (!blingSaveRes.ok) {
            const errTxt = await blingSaveRes.text();
            return res.status(400).json({ error: `Erro ao enviar ficha completa para o Bling: ${errTxt}` });
        }

        if (finalBlingId) {
            await syncStockToBling({ blingId: finalBlingId, sku: skuCode, id: skuCode }, blingTargetStock, blingToken, is3dItem ? 'PREPARE-3D-ALWAYS-IN-STOCK' : 'PREPARE-SHOPEE-ITEM');
        }

        if (prod) {
            prod.sku = skuCode;
            if (finalBlingId) prod.blingId = finalBlingId;
            prod.shopeePrepared = true;
            if (is3dItem) {
                prod.type = '3d';
                prod.stock = 0; // Nunca contabiliza estoque no Hub
                prod.alwaysInStock3d = true;
            }
            await saveDb(db);
        }

        res.json({
            success: true,
            sku: skuCode,
            blingId: finalBlingId,
            photosCount: pictures.length,
            stock: blingTargetStock,
            message: is3dItem
                ? `Produto 3D "${title}" preparado no Bling (sem ANATEL)!\n\n• SKU: ${skuCode}\n• Fotos: ${pictures.length} imagens HD\n• Estoque Vitrine Bling: ${blingTargetStock} un (reposição automática — 0 contabilizado no Hub!)\n\nPronto para exportar para Shopee 02 e TikTok Shop!`
                : `Anúncio "${title}" preparado e atualizado no Bling para a Shopee!\n\n• SKU Centralizado: ${skuCode}\n• Fotos sincronizadas: ${pictures.length} imagens em alta resolução\n• Descrição completa + Medidas (21x21x8cm / 1.15kg) preenchidas\n• Estoque Centralizado: ${stock} un\n\nAgora basta marcar este item no Bling e clicar em "Exportar para Shopee"!`
        });
    } catch (e) {
        console.error('[PREPARE SHOPEE ITEM ERROR]:', e);
        res.status(500).json({ error: e.message || 'Erro ao preparar anúncio para a Shopee.' });
    }
});

app.get('/api/guardian/status', (req, res) => {
    res.json({ success: true, report: global.lastGuardianReport });
});

app.post('/api/guardian/audit', async (req, res) => {
    try {
        // Dispara sync do Bling em background sem travar a resposta rápida da auditoria
        syncBlingOrdersCore().catch(err => console.error('[GUARDIAN BLING BG]', err.message));
        const report = await runSystemGuardianAudit();
        res.json({ success: true, report });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.use((req, res) => {
    res.sendFile(path.join(__dirname, 'dist', 'index.html'));
});

// =====================================================
// AUTO-SYNC POLLER — Busca vendas novas no ML a cada 3 minutos
// Não depende de webhooks. Consulta a API do ML diretamente.
// =====================================================
const POLL_INTERVAL_MS = 2 * 60 * 1000; // 2 minutos (alta frequência para tempo real)

async function pollMercadoLivreOrders() {
    const accountKeys = ['mercadolivre', 'mercadolivre2'];
    const channelMap = { mercadolivre: 'ml1', mercadolivre2: 'ml2' };

    for (const accountKey of accountKeys) {
        try {
            const db = await readDb();
            const creds = db.credentials[accountKey];
            if (!creds || !creds.accessToken || !creds.refreshToken || !creds.userId) {
                continue; // conta não configurada, pular
            }

            const accessToken = await getValidAccessToken(accountKey, db);
            if (!accessToken) {
                console.log(`[AUTO-SYNC] Não foi possível obter token para ${accountKey}. Pulando.`);
                continue;
            }

            // Busca pedidos das ultimas 72 horas para cobrir o fim de semana se o servidor dormir
            const since = new Date(Date.now() - 72 * 60 * 60 * 1000).toISOString();
            const url = `https://api.mercadolibre.com/orders/search?seller=${creds.userId}&order.date_created.from=${since}&sort=date_desc&limit=50`;

            const response = await fetch(url, {
                headers: { 'Authorization': `Bearer ${accessToken}` }
            });

            if (!response.ok) {
                const errText = await response.text();
                console.error(`[AUTO-SYNC] Erro ao buscar pedidos de ${accountKey}:`, errText);
                continue;
            }

            const data = await response.json();
            if (!data || !data.results) {
                console.error(`[AUTO-SYNC] Resposta inválida da API do ML para ${accountKey}:`, data);
                
                // Registra erro no log para alertar o usuário sobre o token inválido
                const freshDb = await readDb();
                freshDb.integrationLogs = freshDb.integrationLogs || [];
                freshDb.integrationLogs.push({
                    id: `log_autosync_error_${Date.now()}`,
                    timestamp: new Date().toLocaleTimeString('pt-BR'),
                    type: 'error',
                    message: `⚠️ [AUTO-SYNC] Falha ao sincronizar vendas da conta ${accountKey}. Por favor, reconecte a conta no painel de Integrações.`
                });
                await saveDb(freshDb);
                continue;
            }
            if (data.results.length === 0) {
                continue;
            }

            // Recarrega DB fresco para cada verificação
            const freshDb = await readDb();
            const existingIds = new Set(freshDb.sales.map(s => s.id));
            let newCount = 0;

            for (const order of data.results) {
                const orderId = String(order.id);
                const packIdStr = order.pack_id ? String(order.pack_id) : null;

                // Pula se já existe (checa por orderId, externalId, blingOrderId ou packId)
                const alreadyExists = freshDb.sales.some(s => 
                    s.id === orderId || 
                    s.externalId === orderId || 
                    s.blingOrderId === orderId ||
                    (packIdStr && (s.packId === packIdStr || s.externalId === packIdStr))
                );
                if (alreadyExists) continue;
                if (order.status === 'cancelled') continue;

                // Pula se não está pago
                if (order.status !== 'paid') continue;

                const channelId = channelMap[accountKey];
                const buyer = `${order.buyer.first_name || ''} ${order.buyer.last_name || ''}`.trim() || order.buyer.nickname || 'Comprador ML';
                const grossValue = order.total_amount;
                const todayStr = new Date().toISOString().split('T')[0];

                // Dados do produto
                const firstItem = order.order_items && order.order_items[0];
                let productId = firstItem ? firstItem.item.id : 'unknown';
                let productName = firstItem ? firstItem.item.title : 'Produto ML';
                let quantity = firstItem ? firstItem.quantity : 1;

                // Busca frete
                let shipping = 0;
                if (order.shipping && order.shipping.id) {
                    try {
                        const shipRes = await fetch(`https://api.mercadolibre.com/shipments/${order.shipping.id}`, {
                            headers: { 'Authorization': `Bearer ${accessToken}` }
                        });
                        if (shipRes.ok) {
                            const shipData = await shipRes.json();
                            // Se o frete foi grátis para o comprador (custo 0), o custo cobrado do vendedor fica em base_cost ou cost
                            if (order.shipping.free_shipping || (shipData.shipping_option && shipData.shipping_option.cost === 0)) {
                                shipping = parseFloat(shipData.list_cost) || parseFloat(shipData.cost) || 0.0;
                            } else if (shipData.shipping_option && shipData.shipping_option.cost !== undefined) {
                                shipping = parseFloat(shipData.shipping_option.cost);
                            }
                        }
                    } catch (e) {
                        // ignora erro de frete
                    }
                }

                // Fallback para regras do canal cadastradas se o frete for importado como zero
                if (shipping === 0 && channelId !== 'direta') {
                    const chan = freshDb.channels.find(c => c.id === channelId);
                    if (chan) {
                        if (chan.hasFreeShippingThreshold) {
                            if (grossValue >= chan.freeShippingThreshold) {
                                shipping = chan.defaultSellerShippingCost || 0.0;
                            } else {
                                shipping = chan.defaultBelowThresholdShippingCost || 0.0;
                            }
                        } else {
                            shipping = chan.defaultSellerShippingCost || 0.0;
                        }
                    }
                }

                // Verifica se o produto existe no catálogo (incluindo externalIds de anúncios gêmeos e SKU)
                let product = freshDb.products.find(p =>
                    p.id === productId ||
                    p.sku === productId ||
                    (p.externalIds && p.externalIds.includes(productId)) ||
                    (p.name && p.name.toLowerCase() === productName.toLowerCase())
                );
                if (!product) {
                    const guessedType = isRealFilamentName(productName) || /placa\s+base|hotend|\bbico\b|pei\b/i.test(productName) ? 'resale' : '3d';
                    product = {
                        id: productId,
                        name: productName,
                        type: guessedType,
                        stock: 0,
                        weight: guessedType === '3d' ? 100 : 0,
                        printTime: guessedType === '3d' ? 5.0 : 0,
                        filamentCost: 95.00,
                        machineHourCost: 2.00,
                        finishingCost: 2.00,
                        packagingCost: 2.50,
                        failRate: 10,
                        acquisitionCost: guessedType === 'resale' ? grossValue * 0.5 : 0,
                        isPendingConfig: true
                    };
                    freshDb.products.push(product);
                }

                // Produtos 3D sob encomenda NÃO contabilizam estoque nem descontam bobinas — somente registram a venda!
                if (is3dPrintedProduct(product)) {
                    product.stock = 0;
                } else if (product.stock !== undefined) {
                    const oldStock = product.stock;
                    product.stock = Math.max(0, product.stock - quantity);
                    if (oldStock !== product.stock) {
                        freshDb.integrationLogs = freshDb.integrationLogs || [];
                        freshDb.integrationLogs.push({
                            id: `log_autosync_stock_${Date.now()}_${Math.random().toString().slice(-3)}`,
                            timestamp: new Date().toLocaleTimeString('pt-BR'),
                            type: 'info',
                            message: `📦 Estoque atualizado: -${quantity} un de "${product.name}" (Restam ${product.stock} un).`
                        });
                        await propagateStockToAllFronts(product, freshDb, 'AUTOSYNC-ML-ORDER', productId);
                    }
                }

                // Registra a venda
                freshDb.sales.unshift({
                    id: orderId,
                    packId: packIdStr,
                    date: order.date_closed || order.date_created || new Date().toISOString(),
                    channelId,
                    productId: product.id,
                    quantity,
                    grossValue,
                    shipping,
                    status: 'Pago'
                });

                // Log
                freshDb.integrationLogs = freshDb.integrationLogs || [];
                freshDb.integrationLogs.push({
                    id: `log_autosync_${Date.now()}_${Math.random().toString().slice(-3)}`,
                    timestamp: new Date().toLocaleTimeString('pt-BR'),
                    type: 'success',
                    message: `🔄 [AUTO-SYNC] Pedido #${orderId} de ${buyer} importado automaticamente. Produto: "${productName}" — R$ ${grossValue.toFixed(2)}`
                });

                if (product.isPendingConfig) {
                    freshDb.integrationLogs.push({
                        id: `log_autosync_prod_${Date.now()}_${Math.random().toString().slice(-3)}`,
                        timestamp: new Date().toLocaleTimeString('pt-BR'),
                        type: 'info',
                        message: `🆕 Produto "${productName}" importado automaticamente ao catálogo.`
                    });
                }

                existingIds.add(orderId);
                newCount++;
            }

            // Limita logs e salva
            if (newCount > 0) {
                if (freshDb.integrationLogs.length > 50) {
                    freshDb.integrationLogs = freshDb.integrationLogs.slice(-50);
                }
                await saveDb(freshDb);
                console.log(`[AUTO-SYNC] ✅ ${newCount} nova(s) venda(s) importada(s) da conta ${accountKey}.`);
            }
        } catch (err) {
            console.error(`[AUTO-SYNC] Erro geral ao sincronizar ${accountKey}:`, err.message);
        }
    }
}

// Atualiza status de vendas canceladas no ML
async function pollCancelledOrders() {
    try {
        const db = await readDb();
        const creds = db.credentials.mercadolivre;
        if (!creds || !creds.accessToken || !creds.userId) return;

        const accessToken = await getValidAccessToken('mercadolivre', db);
        if (!accessToken) return;

        // Busca pedidos cancelados recentes
        const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
        const url = `https://api.mercadolibre.com/orders/search?seller=${creds.userId}&order.status=cancelled&order.date_created.from=${since}&limit=50`;

        const response = await fetch(url, {
            headers: { 'Authorization': `Bearer ${accessToken}` }
        });

        if (!response.ok) return;
        const data = await response.json();
        if (!data.results) return;

        const freshDb = await readDb();
        let updated = false;

        for (const order of data.results) {
            const sale = freshDb.sales.find(s => s.id === String(order.id) && s.status !== 'Cancelado');
            if (sale) {
                sale.status = 'Cancelado';
                
                // Devolver ao estoque (somente produtos de revenda/filamentos; 3D não contabiliza estoque)
                const product = freshDb.products?.find(p => p.id === sale.productId || (p.externalIds && p.externalIds.includes(sale.productId)));
                if (product && !is3dPrintedProduct(product)) {
                    const qty = sale.quantity || 1;
                    if (product.stock !== undefined) {
                        product.stock += qty;
                        await propagateStockToAllFronts(product, freshDb, 'AUTOSYNC-ML-CANCEL');
                    }
                }

                updated = true;
                console.log(`[AUTO-SYNC] Pedido #${order.id} marcado como cancelado e estoque devolvido.`);
            }
        }

        if (updated) await saveDb(freshDb);
    } catch (err) {
        console.error('[AUTO-SYNC] Erro ao verificar cancelamentos:', err.message);
    }
}


// ==========================================
// TIKTOK SHOP INTEGRATION
// ==========================================


// ==========================================
// 🛡️ AGENTE GUARDIÃO (ML ↔ BLING ↔ PRINTOU HUB)
// Monitoramento contínuo e auto-correção 24/7
// ==========================================
global.lastGuardianReport = {
    lastRunAt: null,
    status: 'aguardando',
    mlStatus: 'OK',
    blingStatus: 'OK',
    hubStatus: 'OK',
    checkedProducts: 0,
    checkedSales: 0,
    fixedStockCount: 0,
    fixedSalesCount: 0,
    details: []
};

async function runSystemGuardianAudit() {
    const details = [];
    let fixedStockCount = 0;
    let fixedSalesCount = 0;
    let mlStatus = 'OK';
    let blingStatus = 'OK';
    let hubStatus = 'OK';

    try {
        const db = await readDb();

        // 1. Verificar Tokens OAuth (Mercado Livre e Bling)
        const mlToken = await getValidAccessToken('mercadolivre', db);
        if (!mlToken) {
            mlStatus = 'ALERTA: Token ML indisponível';
            details.push('⚠️ Token do Mercado Livre não pôde ser validado.');
        }

        const blingToken = await getBlingValidAccessToken().catch(() => null);
        if (!blingToken) {
            blingStatus = 'ALERTA: Token Bling indisponível';
            details.push('⚠️ Token do Bling ERP não pôde ser validado.');
        }

        // 2. Auditar e Alinhar Estoque tendo o MERCADO LIVRE como Fonte da Verdade (somente Filamentos Reais)
        // + Manter Estoque Vitrine (99 un) no Bling para Produtos 3D marcados com alwaysInStock3d (sem contabilizar estoque no Hub!)
        const allMlbIds = new Set();
        for (const p of (db.products || [])) {
            if (is3dPrintedProduct(p) || !isRealFilamentName(p.name)) continue;
            [p.id, p.sku, ...(p.externalIds || [])].forEach(id => {
                if (String(id || '').startsWith('MLB')) allMlbIds.add(String(id).trim());
            });
        }

        const idArr = Array.from(allMlbIds);
        const mlMap = new Map();
        if (mlToken && idArr.length > 0) {
            for (let i = 0; i < idArr.length; i += 20) {
                const batch = idArr.slice(i, i + 20);
                const r = await fetch(`https://api.mercadolibre.com/items?ids=${batch.join(',')}&attributes=id,title,available_quantity,status,sub_status,last_updated`, {
                    headers: { 'Authorization': `Bearer ${mlToken}` }
                });
                if (r.ok) {
                    const d = await r.json();
                    for (const x of d) {
                        if (x.code === 200 && x.body) mlMap.set(x.body.id, x.body);
                    }
                } else {
                    // Fallback item-a-item quando um lote retorna 403/erro (zero pontos cegos no ML)
                    for (const singleId of batch) {
                        try {
                            const sr = await fetch(`https://api.mercadolibre.com/items/${singleId}?attributes=id,title,available_quantity,status,sub_status,last_updated`, {
                                headers: { 'Authorization': `Bearer ${mlToken}` }
                            });
                            if (sr.ok) {
                                const sd = await sr.json();
                                if (sd && sd.id) mlMap.set(sd.id, sd);
                            }
                        } catch {}
                    }
                }
            }

            // Consultar saldos reais no Bling ERP (em lotes de 50) para Filamentos Reais (principal + gêmeos) + Produtos 3D alwaysInStock3d
            const blingStockMap = new Map();
            if (blingToken) {
                const blingIdsToQuery = Array.from(new Set(
                    (db.products || [])
                        .filter(p => (p.blingId || (Array.isArray(p.blingIds) && p.blingIds.length > 0)) && (
                            (!is3dPrintedProduct(p) && isRealFilamentName(p.name)) ||
                            (is3dPrintedProduct(p) && p.alwaysInStock3d === true && !isRealFilamentName(p.name))
                        ))
                        .flatMap(p => [p.blingId, ...(Array.isArray(p.blingIds) ? p.blingIds : [])])
                        .map(id => Number(id))
                        .filter(id => Number.isFinite(id) && id > 0)
                ));
                for (let i = 0; i < blingIdsToQuery.length; i += 50) {
                    if (i > 0) await new Promise(res => setTimeout(res, 360));
                    const chunk = blingIdsToQuery.slice(i, i + 50);
                    const qs = chunk.map(id => `idsProdutos[]=${id}`).join('&');
                    try {
                        const sr = await fetch(`https://api.bling.com.br/Api/v3/estoques/saldos/${BLING_DEFAULT_DEPOSIT_ID}?${qs}`, {
                            headers: { 'Authorization': `Bearer ${blingToken}` }
                        });
                        if (sr.ok) {
                            const sd = await sr.json();
                            for (const item of (sd.data || [])) {
                                if (item?.produto?.id) {
                                    blingStockMap.set(Number(item.produto.id), Number(item.saldoFisicoTotal) || 0);
                                }
                            }
                        }
                    } catch {}
                }
            }

            // MERCADO LIVRE É 100% SOMENTE LEITURA (Fonte da Verdade) — nunca alterar anúncios no ML!
            for (const hp of (db.products || [])) {
                // Regra 3D: NUNCA contabiliza estoque no Hub (sempre 0).
                // Se alwaysInStock3d === true, mantém 99 un de vitrine no Bling (Shopee 02 / TikTok Shop) sem tocar em filamentos!
                if (is3dPrintedProduct(hp)) {
                    if (hp.stock !== 0) {
                        hp.stock = 0;
                        fixedStockCount++;
                    }
                    if (blingToken && hp.alwaysInStock3d === true && !isRealFilamentName(hp.name)) {
                        const all3dBids = Array.from(new Set(
                            [hp.blingId, ...(Array.isArray(hp.blingIds) ? hp.blingIds : [])]
                                .map(id => Number(id))
                                .filter(id => Number.isFinite(id) && id > 0)
                        ));
                        const low3dBids = all3dBids.filter(bid => blingStockMap.has(bid) && blingStockMap.get(bid) < THREED_ALWAYS_IN_STOCK_QTY);
                        if (low3dBids.length > 0) {
                            const curList = low3dBids.map(bid => blingStockMap.get(bid)).join('/');
                            details.push(`🖨️ Vitrine 3D reposta no Bling [${hp.id}] "${(hp.name || '').slice(0, 38)}" (${low3dBids.length} item(ns)): ${curList}→${THREED_ALWAYS_IN_STOCK_QTY} un (Hub=0)`);
                            await syncStockToBling({ ...hp, blingId: low3dBids[0], blingIds: low3dBids }, THREED_ALWAYS_IN_STOCK_QTY, blingToken, 'GUARDIAN-3D-ALWAYS-IN-STOCK');
                            fixedStockCount++;
                        }
                    }
                    continue;
                }
                if (!isRealFilamentName(hp.name)) {
                    if (hp.stock === undefined || hp.stock === null) {
                        hp.stock = 0;
                        fixedStockCount++;
                    }
                    continue;
                }
                const cIds = Array.from(new Set([hp.id, hp.sku, ...(hp.externalIds || [])].filter(id => String(id || '').startsWith('MLB'))));
                const mlItems = cIds.map(id => mlMap.get(id)).filter(Boolean);
                const activeMatches = mlItems.filter(it => it.status === 'active');

                const latestMlUpdatedMs = mlItems.reduce((mx, it) => {
                    const t = Date.parse(it.last_updated || '');
                    return Number.isFinite(t) && t > mx ? t : mx;
                }, 0);
                const manualUpdatedMs = Date.parse(hp.manualStockUpdatedAt || '') || 0;
                // Respeita qualquer edição manual no Hub mais recente que o ML (inclusive zerar para 0!)
                const hasNewerManualStock = manualUpdatedMs > 0 && manualUpdatedMs > latestMlUpdatedMs;

                // Verifica se houve venda paga recente no TikTok/Shopee DEPOIS da última atualização do ML
                // (como o ML é somente leitura, o ML pode estar desatualizado para cima — nunca ressuscitar estoque!)
                const prodIdSet = new Set([hp.id, hp.sku, ...(hp.externalIds || [])].filter(Boolean));
                let latestNonMlSaleMs = 0;
                for (const s of (db.sales || [])) {
                    if (s.status !== 'Cancelado' && (s.channelId === 'tiktok' || s.channelId === 'shopee') && prodIdSet.has(s.productId)) {
                        const t = Date.parse(s.date || '');
                        if (Number.isFinite(t) && t > latestNonMlSaleMs) latestNonMlSaleMs = t;
                    }
                }
                const hasNewerNonMlSale = latestNonMlSaleMs > 0 && latestNonMlSaleMs > latestMlUpdatedMs;

                const allProdBlingIds = Array.from(new Set(
                    [hp.blingId, ...(Array.isArray(hp.blingIds) ? hp.blingIds : [])]
                        .map(id => Number(id))
                        .filter(id => Number.isFinite(id) && id > 0)
                ));
                const knownBlingBalances = allProdBlingIds.filter(bid => blingStockMap.has(bid)).map(bid => blingStockMap.get(bid));
                const minBlingStock = knownBlingBalances.length > 0 ? Math.min(...knownBlingBalances) : null;

                let targetStock = null;
                let syncReason = 'GUARDIAN-ML-SYNC';

                if (hasNewerManualStock) {
                    // Edição manual mais recente no Hub (ex: zerar para 0 ou repor 10) tem prioridade absoluta sobre ML desatualizado
                    targetStock = Math.max(0, parseInt(hp.stock) || 0);
                    syncReason = 'GUARDIAN-MANUAL-PRESERVE';
                    if (activeMatches.length === 0 && targetStock > 0) {
                        details.push(`⚠️ [${hp.sku || hp.id}] "${(hp.name || '').slice(0, 36)}" tem ${targetStock} un no Hub/Bling (edição manual), mas está PAUSADO no ML — reative no ML!`);
                    }
                } else if (activeMatches.length > 0) {
                    const primaryMatch = activeMatches.find(it => it.id === hp.sku) || activeMatches.find(it => it.id === hp.id);
                    const mlQty = primaryMatch
                        ? (parseInt(primaryMatch.available_quantity) || 0)
                        : Math.min(...activeMatches.map(it => parseInt(it.available_quantity) || 0));

                    if (hasNewerNonMlSale) {
                        // Venda recente no TikTok/Shopee após última atualização do ML: NUNCA aumentar Bling/Hub com saldo antigo do ML!
                        const currentSafe = minBlingStock !== null ? Math.min(Number(hp.stock) || 0, minBlingStock) : (Number(hp.stock) || 0);
                        targetStock = Math.min(mlQty, Math.max(0, currentSafe));
                        syncReason = 'GUARDIAN-TIKTOK-PROTECT';
                    } else {
                        targetStock = mlQty;
                    }
                } else if (mlItems.length > 0) {
                    // TODOS os anúncios no ML estão pausados/inativos/encerrados:
                    // REGRA DE SEGURANÇA: NUNCA ressuscitar estoque a partir de anúncio PAUSADO no ML!
                    // Sempre zera Hub e Bling se algum ainda estiver > 0 (ou mantém 0).
                    targetStock = 0;
                }

                if (targetStock !== null) {
                    const hubDiff = Number(hp.stock) !== targetStock;
                    const blingDiff = allProdBlingIds.some(bid => blingStockMap.has(bid) && blingStockMap.get(bid) !== targetStock);

                    if (hubDiff || blingDiff) {
                        const blingSummary = allProdBlingIds.length > 0
                            ? allProdBlingIds.map(bid => (blingStockMap.has(bid) ? blingStockMap.get(bid) : '?')).join('/')
                            : '?';
                        details.push(`📦 Estoque Hub + Bling alinhados [${hp.sku || hp.id}] "${(hp.name || '').slice(0, 38)}": Hub ${hp.stock}→${targetStock} | Bling ${blingSummary}→${targetStock} un`);
                        hp.stock = targetStock;
                        if (blingToken) await syncStockToBling(hp, targetStock, blingToken, syncReason);
                        fixedStockCount++;
                    }
                }
            }
        }

        // 3. Auditar Integridade das Vendas (Frete TikTok = 0, Comissão Afiliado 8% em Filamentos TikTok)
        for (const s of (db.sales || [])) {
            if (s.channelId === 'tiktok') {
                if (parseFloat(s.shipping) > 0) {
                    s.shipping = 0;
                    fixedSalesCount++;
                }
                const prod = (db.products || []).find(p => p.id === s.productId || (p.externalIds && p.externalIds.includes(s.productId)));
                const isFil = (prod && prod.type === 'resale') || /filamento|\bpla\b|petg|\babs\b|\btpu\b|\basa\b|elegoo|fusionx|soleyin/i.test(`${prod?.name || ''} ${s.notes || ''}`);
                if (s.isAffiliate === undefined) {
                    s.isAffiliate = isFil;
                    s.affiliateRate = isFil ? 8 : 0;
                    fixedSalesCount++;
                }
            }
        }

        if (fixedStockCount > 0 || fixedSalesCount > 0) {
            db.integrationLogs = db.integrationLogs || [];
            db.integrationLogs.push({
                id: `log_guardian_${Date.now()}`,
                timestamp: new Date().toLocaleTimeString('pt-BR'),
                type: 'info',
                message: `🛡️ [AGENTE GUARDIÃO] Auto-correção concluída: ${fixedStockCount} estoque(s) e ${fixedSalesCount} venda(s) alinhados com o Mercado Livre.`
            });
            await saveDb(db, ['sales', 'products', 'integrationLogs']);
        }

        global.lastGuardianReport = {
            lastRunAt: new Date().toISOString(),
            status: (fixedStockCount > 0 || fixedSalesCount > 0) ? 'CORRIGIDO AUTOMATICAMENTE' : '100% ALINHADO COM ML',
            mlStatus,
            blingStatus,
            hubStatus,
            checkedProducts: (db.products || []).length,
            blingProductsCount: mlMap.size,
            checkedSales: (db.sales || []).length,
            fixedStockCount,
            fixedSalesCount,
            details: details.slice(0, 30)
        };

        return global.lastGuardianReport;
    } catch (err) {
        console.error('[GUARDIAN AGENT] Erro na auditoria:', err.message);
        global.lastGuardianReport.status = 'ERRO: ' + err.message;
        return global.lastGuardianReport;
    }
}



// Executa o Agente Guardião + Sync Financeiro Bling -> Hub automaticamente a cada 10 minutos
setInterval(async () => {
    await runSystemGuardianAudit().catch(err => console.error('[GUARDIAN INTERVAL]', err.message));
    await syncBlingOrdersCore().catch(err => console.error('[BLING ORDERS INTERVAL]', err.message));
    await syncBlingFinancialAccounts().catch(err => console.error('[BLING FINANCE INTERVAL]', err.message));
}, 10 * 60 * 1000);
setTimeout(async () => {
    await runSystemGuardianAudit().catch(err => console.error('[GUARDIAN STARTUP]', err.message));
    await syncBlingOrdersCore().catch(err => console.error('[BLING ORDERS STARTUP]', err.message));
    await syncBlingFinancialAccounts().catch(err => console.error('[BLING FINANCE STARTUP]', err.message));
}, 15000);

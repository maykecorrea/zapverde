require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { getSupabaseConfig, getSupabaseStatus, syncAllToSupabase } = require('../services/supabaseStore');

const DB_PATH = path.join(__dirname, '..', 'data', 'db.json');

(async () => {
  const cfg = getSupabaseConfig();
  if (!cfg.enabled) {
    console.error('❌ Configure SUPABASE_URL e SUPABASE_SECRET_KEY (ou SUPABASE_SERVICE_ROLE_KEY) no arquivo .env antes de rodar a migração.');
    process.exit(1);
  }
  if (!fs.existsSync(DB_PATH)) {
    console.error('❌ Nenhum arquivo data/db.json encontrado para migrar.');
    process.exit(1);
  }

  const db = JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
  const workspaces = Object.values(db.workspaces || {});
  const counts = {
    users: (db.users || []).length,
    workspaces: workspaces.length,
    products: workspaces.reduce((a, w) => a + (w.products || []).length, 0),
    clients: workspaces.reduce((a, w) => a + (w.clients || []).length, 0),
    waContacts: workspaces.reduce((a, w) => a + (w.waContacts || []).length, 0),
    conversations: workspaces.reduce((a, w) => a + (w.conversations || []).length, 0),
    appointments: workspaces.reduce((a, w) => a + (w.appointments || []).length, 0),
    recoveries: workspaces.reduce((a, w) => a + (w.recoveries || []).length, 0)
  };
  console.log('🚀 Migrando para o Supabase:', JSON.stringify(counts));

  const ok = await syncAllToSupabase(db);
  if (ok) {
    console.log('✅ Migração concluída com 100% de sucesso no Supabase!');
    process.exit(0);
  } else {
    console.error('❌ Falha na migração:', getSupabaseStatus().lastError || 'Verifique schema e credenciais.');
    process.exit(1);
  }
})();

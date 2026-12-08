// Saves the billing function's address in Vault (`billing_function_url`) for the nightly billing re-check
// (migration 0040). Once per project; running it again just rewrites the same address.
//   node scripts/billing-recheck-url.js          the dev project (the linked one)
//   node scripts/billing-recheck-url.js --prod   the live project (only with the owner's OK, at launch)
const { execFileSync } = require('child_process');
const fs = require('fs'); const path = require('path');

const ROOT = path.join(__dirname, '..');
const PROD_REF = 'ulxiphcgningbjgrvdui';
const prod = process.argv.includes('--prod');
const ref = prod ? PROD_REF : fs.readFileSync(path.join(ROOT, 'supabase', '.temp', 'project-ref'), 'utf8').trim();
if (!/^[a-z]{20}$/.test(ref)) throw new Error(`odd project ref: ${ref}`);
const url = `https://${ref}.supabase.co/functions/v1/billing`;
const sql = `do $$ declare sid uuid; begin
  select id into sid from vault.secrets where name = 'billing_function_url';
  if sid is null then perform vault.create_secret('${url}', 'billing_function_url', 'The billing Edge Function, called by the nightly re-check.');
  else perform vault.update_secret(sid, '${url}'); end if;
end $$; select 'billing_function_url set' as result;`;
const target = prod ? ['--linked', '--project-ref', PROD_REF] : ['--linked'];
const out = execFileSync('npx', ['--yes', 'supabase@2.122.0', 'db', 'query', ...target, sql],
  { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
console.log(out.includes('billing_function_url set') ? `${prod ? 'prod' : 'dev'}: ${url}` : out);

import { parseArgs } from 'node:util';
import dotenv from 'dotenv';
import { runHspPilot } from '../src/beta/hspPilot.js';
import { createNationalRailHspClient } from '../src/delays/nationalRailHspClient.js';

dotenv.config({ quiet: true });
const options = {
  date: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, departure: { type: 'string' },
  queue: { type: 'boolean', default: false }, help: { type: 'boolean', default: false },
};
const usage = 'node scripts/checkHspPilotJourney.js --date YYYY-MM-DD --from HAP --to LST --departure HH:MM [--queue]';
let values;
try { ({ values } = parseArgs({ options })); }
catch { console.error(usage); process.exitCode = 1; }
if (values?.help) console.log(usage);
else if (values) {
  try {
    let db, beta;
    if (values.queue && process.env.NATIONAL_RAIL_HSP_PILOT_ENABLED === 'true') {
      [{ supabaseAdmin: db }, { createBetaService: beta }] = await Promise.all([
        import('../src/lib/supabaseAdmin.js'), import('../src/beta/betaService.js'),
      ]);
      beta = beta({ supabase: db });
    }
    const result = await runHspPilot({ input: values, queue: values.queue, db, beta, hsp: createNationalRailHspClient() });
    console.log(JSON.stringify(result, null, 2));
    if (result.status === 'invalid_pilot_journey') process.exitCode = 1;
  } catch {
    console.error(JSON.stringify({ status: 'pilot_check_failed', candidate_created: 'unverified', message: 'Review the pilot configuration. Re-run the same journey to check for an existing candidate before taking another action.' }));
    process.exitCode = 1;
  }
}

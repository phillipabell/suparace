// SupaRace example: N clients each try to spend 1 credit from a wallet that holds N/2.
// Correct code approves at most N/2 spends and the final balance matches. Schema: suparace/quickstart.sql.
//
// A race file default-exports a race, an array of races, or a function ({ client, env }) => race | race[].
// client() returns a new supabase-js client for SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY (no import needed).
// Hooks: setup -> worker (untimed, per worker) -> actor (timed; value = success, null = refused, throw = error)
//        -> invariants (read the database; every check must be true).
//
// Each invariant is one promise the code makes, written once: a name, a kind, the promise in a sentence, the check.
//   kind 'state'      a rule about the final database rows only
//   kind 'agreement'  what the clients were told against what the database holds
// `suparace run` prints the promise next to a failed check; `suparace promises` lists them without running anything.
// The older closure form, invariants: (ctx, out) => ({ name: boolean }), still works.
export default ({ client }) => {
  const admin = client();
  const WALLET = 1;

  // one read of the final balance, shared by the checks of a run
  const finalBalance = (ctx) => (ctx.final ??= admin.from('suparace_wallets').select('balance').eq('id', WALLET).single()
    .then(({ data, error }) => { if (error) throw error; return data.balance; }));

  const base = {
    setup: async ({ items }) => {
      const { error } = await admin.from('suparace_wallets').upsert({ id: WALLET, balance: items });
      if (error) throw error;
      return { start: items };
    },
    worker: async () => {
      const sb = client();
      await sb.from('suparace_wallets').select('id').limit(1); // open the connection before timing
      return sb;
    },
    invariants: [
      { name: 'balance_ge_0', kind: 'state', sql: 'balance >= 0',
        promise: 'The wallet never ends below zero.',
        check: async (ctx) => (await finalBalance(ctx)) >= 0 },
      { name: 'no_overspend', kind: 'agreement',
        promise: 'Clients are never told yes more times than the wallet held credits.',
        check: (ctx, out) => out.successes.length <= ctx.start },
      { name: 'balance_matches', kind: 'agreement',
        promise: 'The final balance equals the start minus every spend a client was told succeeded.',
        check: async (ctx, out) => (await finalBalance(ctx)) === ctx.start - out.successes.length },
    ],
  };

  return [
    {
      ...base,
      name: 'spend:naive',
      // The bug: read the balance, decide in JavaScript, write the new value.
      actor: async (sb) => {
        const { data, error } = await sb.from('suparace_wallets').select('balance').eq('id', WALLET).single();
        if (error) throw error;
        if (data.balance < 1) return null;
        const { error: e2 } = await sb.from('suparace_wallets').update({ balance: data.balance - 1 }).eq('id', WALLET);
        if (e2) throw e2;
        return data.balance - 1;
      },
    },
    {
      ...base,
      name: 'spend:atomic',
      // The fix: one RPC, the check and the write happen in one UPDATE inside Postgres.
      actor: async (sb) => {
        const { data, error } = await sb.rpc('suparace_spend', { p_wallet: WALLET, p_amount: 1 });
        if (error) throw error;
        return data; // null = refused (balance too low)
      },
    },
  ];
};

try { await import('./transport.mjs'); }
catch { process.stderr.write('Collegamento a MediFlow non disponibile.\n'); process.exitCode = 1; }

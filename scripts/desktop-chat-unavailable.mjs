export function desktopChatUnavailable() {
    process.stderr.write('Collegamento a MediFlow non disponibile.\n');
    process.exitCode = 1;
}

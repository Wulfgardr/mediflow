#!/bin/bash
set -u
cd -P "$(dirname "${BASH_SOURCE[0]}")" || exit 1
echo 'Preparo il pacchetto per Claude Desktop e Codex in ChatGPT…'
if folder="$(./MediFlow.command --prepara-chat)" && [[ -d "$folder" ]]; then
    echo 'Pacchetto pronto. Per Claude scegli il file .mcpb. Per ChatGPT apri «Installa in ChatGPT.command».'
    /usr/bin/open "$folder" && exit 0
    printf 'Nel Finder vai a questa cartella con ⇧⌘G\n%s\n' "$folder"
else
    echo 'Non ho installato nulla. Se hai già il pacchetto della versione in uso, puoi aprirlo nel Finder.'
fi
if [[ -t 0 ]]; then read -r -p 'Premi Invio per chiudere.' || true; fi
exit 1

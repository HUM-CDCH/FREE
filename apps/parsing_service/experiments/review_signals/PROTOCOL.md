# Fase 1 – protocollo del benchmark e criteri di promozione (2026-11-28)

Fonti: [design_draft.md](../../../../design_draft.md) 636-693, 742-743, 821, 823-837; un consulto con Codex, verificato nel codice.

## 1. Popolazione e unità
- Snapshot durevole offline: artifact → `publish_final` (`retained.py:200`) con un lease in memoria che registra; mantiene i metadati Catalog una sola volta e promuove le proposte singole senza Evidence a scalari revisionabili (`retained.py:174`).
- Popolazione: si percorre `modelValue`, liste di primitivi, 0 e false inclusi; null e '' esclusi; absent, unprocessed e failed contati a parte.
- Non si usano il proiettore del valutatore (ammette '', `evaluate.py:129`) né `stages.leaves` (salta i booleani, `stages.py:116`).
- Campo = percorso della foglia senza indici. Value Disagreement: il padre va in revisione intera, le alternative non hanno etichette.

## 2. Etichette (una per scalare originale)
- Errore se: contenuto sbagliato, record sbagliato (copia in eccesso o occorrenza di un altro record, via `similarity`/`occurrences`), oppure nessuna Evidence collegata lo sostiene (`bind_gold`). I motivi sovrapposti si conservano.
- Endpoint primario: tutti e tre i motivi. Secondario: solo contenuto o record, perché «Evidence assente» coincide con un indizio.
- Omissioni: report separato, fuori dall'ordine.
- Casi ambigui (binding grossolani, perdita OCR, parafrasi): giudizio cieco dell’autore, applicato prima della taratura (§§9–10).

## 3. Fornitura di errori
- Promozione solo su errori veri del modello:
  - Catalog di taglia reale, 20–40 record (mediana reale 288 scalari, draft:640); con 2 record per documento gli embedding si astengono quasi ovunque.
  - Casi difficili: record adiacenti simili, valori ripetuti, intestazioni ripetute, righe a cavallo di pagina, valori rari corretti, letture sbagliate ripetute.
  - OCR: (a) sostituzioni di caratteri iniettate nel parse canonico prima dell'estrazione (proxy controllato, riportato a parte); (b) scansioni degradate con l'OCR reale sul server.
- Diagnostica fuori promozione: mutazioni dopo l'estrazione (scambio di valore e citazione fra record dello stesso Campo, scambio della sola citazione fra valori uguali, controlli intatti abbinati). Bersagli fissati prima dello scoring; nessun logprob per i valori cambiati.
- Lingue dei template: en, da, de, sv, nb, fr (§9).

## 4. Punteggi (più alto = prima)
- **Token**: media di −logprob dei token scelti, pesata per la frazione dei byte UTF-8 di ciascun token che ricade nel payload dello scalare (escluse virgolette, chiavi e delimitatori).
  - `logprobs: true` aggiunto al corpo solo nel runner, in cattura e in replay; sidecar sigillato con byte e logprob.
  - Sentinella on/off sullo stesso input: se l'uscita cambia oltre la variabilità fra ripetizioni, configurazione separata.
  - vLLM sul server è senza `--logprobs-mode` (default); l'effetto della grammatica sui logprob riportati non è verificato.
  - Attribuzione: Article e Catalog unificato seguono le catture fino all’assemblaggio (§9).
  - Astensione con motivo: fusioni ambigue, JSON riparato, valori riscritti, provider senza logprob. Mai somiglianza del testo.
- **NLI** (mDeBERTa-v3-base-xnli multilingue): 1 − max P(entailment) sui passaggi collegati.
  - Ipotesi a template per lingua con record, Campo e valore tipizzato; premessa con intestazioni e riga di tabella se presenti.
  - Astensione: Evidence assente o input troppo lungo.
- **Embedding** (multilingual-e5-base): `query: ` + valore tipizzato, distanza coseno media dai 3 vicini più prossimi dello stesso Campo nello snapshot.
  - Popolazione minima tarata su {5, 10, 20}.
  - Variante con il testo dell'Evidence come alternativa di taratura; poi se ne fissa una sola.
- **Indizi**: Evidence assente e `verbatim === false`, con l'eccezione dei booleani (`reviewVocabulary.ts:149`); ciascuno misurato separatamente.
- **Soglia assoluta** per tecnica: quella che massimizza il recall al 20% di lavoro sui documenti di taratura; a parità, meno segnalazioni.

## 5. Lavoro e confronto
- Costo: 1 unità per foglia originale ispezionata.
  - Un'azione su un valore intero costa tutte le foglie rimaste (minimo 1).
  - Il credito arriva a fine azione; al limite del budget il lavoro in corso si paga senza credito.
- Bracci di confronto:
  - casuale (10.000 permutazioni con seme);
  - Studio attuale;
  - ogni tecnica da sola;
  - Studio + una tecnica, come motivo debole dopo quelli esistenti;
  - Studio + tutte;
  - indizi: rimozione di uno alla volta.
- Studio: harness che importa i moduli TS (`durableRailModel`, `oneByOneQueue`, `sampleRest`, `useReviewLearning` via `renderHook`). Sta fuori da `apps/studio/src`.
  - Revisore simulato: approva se il valore è corretto, rifiuta se è sbagliato; nessun motivo tenuto in testa; ricalcolo dopo ogni decisione.
  - Le tracce di sessione fisse fanno da test (declassamento dopo 3 approvazioni intere; modifiche e rifiuti lo bloccano).

## 6. Metriche e statistica
- C_d(b) = errori distinti trovati entro ⌈b·W_d⌉ unità, dove W_d è il costo dell'ispezione completa.
  - Recall aggregato ΣC_d/ΣE_d al 10%, 20% e 40% di lavoro.
  - Area sotto la curva recall–lavoro fino al 40%, divisa per 0,4.
- Report:
  - prima per documento, poi l'aggregato;
  - i documenti senza errori entrano nei report di lavoro e di falsi allarmi;
  - le celle fallite restano visibili.
- Divisione fra taratura e promozione per seme e per famiglia di template, prima della generazione. Traduzioni, scansioni, ripetizioni e metodi della stessa famiglia restano insieme.
- Incertezza: bootstrap appaiato per famiglia, con limiti inferiori unilaterali al 95% simultanei sui confronti pianificati.
- Sigilli: PDF, parse, etichette, revisioni dei modelli e dei tokenizer, hardware, soglie, tracce e semi.

## 7. Criteri di promozione (per tecnica, nel suo ambito di provider, metodo e lingua)
| Criterio | Soglia |
| --- | --- |
| Fornitura | ≥30 famiglie indipendenti; ≥100 scalari errati veri su ≥15 famiglie, di cui ≥10 di OCR copiato e ≥10 di record sbagliato. Altrimenti il risultato è inconcludente e non si promuove. |
| Ordine | Al 20% di lavoro, Studio + tecnica guadagna ≥5 punti di recall su Studio e ≥10 sul casuale, con limiti inferiori > 0. Al 10% non perde contro nessuno dei due. Per lingua e metodo. |
| Copertura | Per strategia: ≥95% degli scalari che soddisfano i prerequisiti della tecnica. La quota su tutti gli ammissibili e la copertura fra gli errori sono riportate, con ogni motivo di astensione. |
| Latenza e costo | Sul server, a carico isolato: p95 ≤5 s ogni 100 scalari; memoria riportata. L'impatto concorrente su parsing ed Estrazione si misura nella fase di costruzione. |

Una versione che manca un criterio su un holdout sufficiente è respinta; ritararla richiede nuove famiglie di promozione. Un indizio già in Studio si giudica dal confronto con la sua rimozione.

## 8. Due livelli
1. Pilot descrittivo: pochi documenti, nessuna promozione. Verifica pipeline, attribuzione dei token, parità dei logprob on/off e durata per documento.
2. Run di promozione preregistrato, dimensionato sui tempi del pilot.

## 9. Decisioni dell'autore (2026-11-28)
- Pilot descrittivo, poi run pieno preregistrato con i criteri della sezione 7 (≥30 famiglie, ≥100 errori veri, +5/+10 punti al 20%).
- Lingue dei template: inglese, danese, tedesco, svedese/norvegese, francese.
- Token anche sul Catalog unificato, con patch sperimentali di unified.py nel solo runner.
- Etichette ambigue: le risolve l'autore, senza vedere i punteggi; il resto è automatico.
- Modelli: mDeBERTa-v3-base-xnli multilingue, multilingual-e5-base; girano sul server del vLLM.
- Codice di analisi in experiments/review_signals (fuori dal sigillo di synthetic_pdf); in synthetic_pdf solo cattura logprob, generatore, varianti OCR, input.pdf.
- NLI ed embedding in un container temporaneo dall'immagine vllm/vllm-openai sul server, a estrazioni ferme.


## 10. Conferma preregistrata

La [preregistrazione v1](CONFIRMATION.md) fissa le famiglie nuove, i tre bracci Studio aggiuntivi
e la verifica per lingua e metodo. La scheda cieca si prepara prima della taratura. Il report
registra i verdetti applicati e il digest delle etichette. Il pilot con giudizi pendenti resta esplorativo.

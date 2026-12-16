import { createContext, useContext } from 'react'
import type { JobSummary, WorkspaceState } from '../src/workspace.ts'

const errors: Record<string, string> = {
  download_busy: 'Un download è già in corso. Controlla «Modelli PDF».',
  layout_missing: 'Mancano i pesi del layout Docling. Apri «Modelli PDF» e scegli «Prepara layout».',
  ocr_missing: 'Manca Granite Docling. In «Modelli PDF» scegli «Prepara OCR» oppure disattiva l’OCR.',
  conversion_failed: 'Lettura del PDF interrotta. Verifica che il file si apra e riprova.',
  invalid_pdf: 'Scegli un documento PDF valido.', invalid_pdf_size: 'Il PDF deve essere inferiore a 100 MB.',
  project_busy: 'Il progetto è in uso. Attendi la fine delle operazioni.',
  source_changed: 'La copia locale è cambiata. Verifica il documento originale.',
  source_incomplete: 'Lettura parziale. Controlla le pagine segnalate e ripeti con OCR.',
  cancelled: 'Operazione annullata.', connection_missing: 'Seleziona una connessione prima di inviare.',
  invalid_connection: 'Controlla indirizzo, identificativo del modello e credenziale.',
  credential_missing: 'Credenziale assente. Configura di nuovo la connessione.',
  credential_rejected: 'Accesso rifiutato. Verifica la chiave o accedi nuovamente a Codex.',
  keyring_unavailable: 'Portachiavi non disponibile. Sbloccalo o usa una chiave di sessione.',
  model_not_found: 'Il provider non offre il modello indicato.',
  connection_changed: 'La connessione è cambiata. Verifica il modello e la destinazione.',
  provider_unavailable: 'Il provider non risponde. Verifica la connessione e riprova.',
  incompatible_schema: 'Il modello non supporta il formato richiesto per i risultati.',
  invalid_request: 'Controlla i dati inseriti e riprova.', duplicate: 'Dai a ogni campo un nome diverso.',
  save_failed: 'Salvataggio non riuscito. Controlla lo spazio disponibile.',
  unknown_call: 'La richiesta precedente potrebbe essere stata addebitata. Verifica prima di riprendere.',
  review_changed: 'Esistono modifiche più recenti. Riapri la versione corrente.',
  invalid_schema: 'Verifica tipo, descrizione e nomi dei campi dello schema.',
  sample_required: 'Completa una prova di questa versione dello schema prima di approvarla.',
  schema_unapproved: 'Approva lo schema dopo aver controllato il campione.',
  invalid_edit: 'Il nuovo valore non corrisponde al tipo del campo.',
  export_failed: 'Esportazione non riuscita. Scegli un’altra cartella con l’estensione corretta.',
  service_unavailable: 'Servizio locale non disponibile. Riapri FREE.',
  context_exceeded: 'La richiesta supera il contesto del modello.',
  reader_failed: 'Lettore interrotto. Verifica il PDF e riprendi dall’ultimo salvataggio.',
}
export const explain = (reason: unknown) => errors[reason instanceof Error ? reason.message : String(reason)] ?? 'Operazione non riuscita. Controlla i dati e riprova.'
export type Work = (label: string, operation: () => Promise<void | string>) => Promise<boolean>
export const Session = createContext<{
  data: WorkspaceState; work: Work; busy: string; error: string; notice: string; connect: () => void
}>(null!)
export const useSession = () => useContext(Session)

const states = {
  queued: 'QUEUED', running: 'RUNNING', interrupted: 'INTERRUPTED',
  paused: 'PAUSED', stopped: 'STOPPED', complete: 'COMPLETED', failed: 'FAILED',
} as const

export function jobStatus({ state, intent }: JobSummary) {
  if (state === 'running' && intent !== 'RUN') return intent === 'PAUSE' ? 'PAUSING' : 'STOPPING'
  if (state === 'queued' && intent !== 'RUN') return intent === 'PAUSE' ? 'PAUSED' : 'STOPPED'
  return states[state]
}

export function destination(data: WorkspaceState, role: keyof WorkspaceState['roles']) {
  const target = data.roles[role]
  if (target && target.credential !== 'forgotten' && !data.sessionMissing.includes(target.id)) return target
}

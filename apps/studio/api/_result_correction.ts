import type { DurablePage } from 'extraction/durable-types'
import { executeSchemaSuggestion, type ModelCaller, type ModelDependencies } from './_model_execution.js'
import type { GeneralExecutionTarget } from './_provider.js'
import { schemaSourceExcerpts } from './_schema.js'
import { answerRoute } from './_schema_chat.js'
import { traceModelCall } from '../server/tracing.js'
import type { ResultCorrectionProposal } from '../shared/resultCorrection.contract.js'
import {
  correctionProposalOf,
  RESULT_CORRECTION_INSTRUCTIONS,
  resultCorrectionPrompt,
  valueTable,
  type CorrectionCall,
  type CorrectionRequest,
  type ResultToCorrect as CoreResultToCorrect,
} from './_result_correction_core.js'

export {
  VALUE_TABLE_BUDGET,
  RESULT_CORRECTION_INSTRUCTIONS,
  valueLabel,
  valueTable,
  resultCorrectionPrompt,
  misfitTemplateChange,
  quoted,
  routeFacts,
  correctionProposalOf,
  type CorrectionCall,
  type CorrectionFact,
  type CorrectionRequest,
  type ValueTableResult,
} from './_result_correction_core.js'

/** One saved value of a result page, as Results reads it: the model's value, with the researcher's latest decision. */
export type CorrectableValue = DurablePage['values'][number]
/** The result a chat message corrects: one pinned snapshot's values and the Markdown of the source they were read from. */
export type ResultToCorrect = CoreResultToCorrect<CorrectableValue>

/** One request on a general route: the values and the message in the guidance, the source (excerpted past
 *  `EXCERPT_THRESHOLD`) as the document. Exported for the live evaluation of its routing. */
export async function proposeCorrectionsOnRoute(
  target: GeneralExecutionTarget,
  result: ResultToCorrect,
  request: CorrectionRequest,
  call: CorrectionCall = {},
): Promise<ResultCorrectionProposal> {
  const table = valueTable(result.values)
  const { response } = await executeSchemaSuggestion(target, {
    instructions: RESULT_CORRECTION_INSTRUCTIONS,
    guidance: resultCorrectionPrompt(table, request),
    documentParts: [{ type: 'text', text: schemaSourceExcerpts(result.markdown).text }],
    temperature: call.temperature,
    signal: call.signal,
  })
  return correctionProposalOf(response, result, table, request.message)
}

/** The Assistant proposes corrections for this snapshot. Nothing is saved here. */
export function proposeResultCorrections(
  caller: ModelCaller,
  result: ResultToCorrect,
  request: CorrectionRequest,
  call: CorrectionCall = {},
  dependencies: ModelDependencies = {},
): Promise<ResultCorrectionProposal> {
  return traceModelCall('result-correction', async () => {
    const assistant = await answerRoute(caller, call, dependencies)
    return proposeCorrectionsOnRoute(assistant, result, request, call)
  })
}

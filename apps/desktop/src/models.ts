import { reviewModels } from './review-models.ts'

// Pinned public weights. The optional CUDA runtime has a separate signed descriptor.
export const models = {
  layout: {
    repo: 'docling-project/docling-layout-heron-101', revision: '2e4993cf6bb211112084a2f80938f26138008917',
    files: [
      { name: 'config.json', size: 3269, sha256: '8cf34c2562f519819fe83dd3a0e53502c447161dd73c8956ce59323b201b350d' },
      { name: 'model.safetensors', size: 306814140, sha256: 'c11fe1df2087f29c77359834ac34700a5d9a41516b3387a3df0d7c3d52440c4e' },
      { name: 'preprocessor_config.json', size: 444, sha256: 'cd38cd59999e7a95d68e487fbe5132df3d4e5c32a0836add57e6126ba0c4eaf1' },
    ],
  },
  // Docling's v2.3.0 snapshot. Keep both modes in lockstep with kei_exp.weights._TABLE_FILES.
  table: {
    repo: 'docling-project/docling-models', revision: 'fc0f2d45e2218ea24bce5045f58a389aed16dc23',
    files: [
      { name: 'model_artifacts/tableformer/accurate/tm_config.json', size: 7060, sha256: '984e122ceb8ccf84d84c9d2882f6f2302a44b4f1e577babd6289892c36f3cffd' },
      { name: 'model_artifacts/tableformer/accurate/tableformer_accurate.safetensors', size: 212758388, sha256: '2a7d6c924b3cd12fb99a09280ca9c33a89c5d60b93253617d2e088c1a40374d9' },
      { name: 'model_artifacts/tableformer/fast/tm_config.json', size: 7060, sha256: 'dca6762508dddfae6d57d6cb4ef822c6000119dff0f3b6489db7413118c2622a' },
      { name: 'model_artifacts/tableformer/fast/tableformer_fast.safetensors', size: 145453276, sha256: '3119563aab5a7c96fda4d621119b63fd8806272b86c30936d15507616422f718' },
    ],
  },
  ocr: {
    repo: 'ibm-granite/granite-docling-v2-2b', revision: '1188de9c73d1944d15bbd03ea8691fffe9d1ac09',
    files: [
      { name: 'chat_template.jinja', size: 588, sha256: 'a4b0bf4348b014acca131da664d05b61e39d5dc8af980f1913846a57ccc6d289' },
      { name: 'config.json', size: 1798, sha256: 'ad0c99844d84df604a80283fbeedead0f77c10d29694e5e462229f1aa1df208d' },
      { name: 'generation_config.json', size: 236, sha256: '5505d350f4d2e97546fa75b6e41f167eec6b68f72274af6e7456c6c5e583526a' },
      { name: 'model.safetensors', size: 5367138000, sha256: 'c2b92b0eb8d8d94b839f186d4fc6a622dca4e512ca893b5b191439db56cb86a3' },
      { name: 'processor_config.json', size: 789, sha256: 'b3a681c77881e9281d68d3e88f525f48242f2eec4cb311b73a4686507c1a5437' },
      { name: 'tokenizer.json', size: 13385514, sha256: '15021f1dcf6a15acdd41da0894165be39af26e75ca96b0bcd9db9a444fa62461' },
      { name: 'tokenizer_config.json', size: 118519, sha256: 'bd6d42822612120f084dfedaf9774a6ea66df8ad262e90ec3a0855c87cde56ca' },
    ],
  },
  surya: {
    repo: 'datalab-to/surya-ocr-2', revision: 'a4f629809eec889a2c4fa23e197e85b6027e4d96',
    files: [
      { name: 'chat_template.jinja', size: 2872, sha256: '86f17a85672e7f367b5e6c6de6f67f53ede0fba4abb3d67c583a6ef647c1aa85' },
      { name: 'config.json', size: 2582, sha256: 'd83e969a656380a048fc53818d391771a852d488d132d7b49f87661805de84ec' },
      { name: 'generation_config.json', size: 131, sha256: 'fcd6cd2c517d0216bac9fad71663bd5cfadc6234afbd7f52cc481299814e8f79' },
      { name: 'model.safetensors', size: 1372368672, sha256: '5755f82a997dd0b111964fa8b31cc2daef7aeb7a706bbd17d73d6a93ef3f723e' },
      { name: 'preprocessor_config.json', size: 482, sha256: '957eb01d1ea45341a92d543daec95857a7cbeff5803834bc0603b27ba7b41b3f' },
      { name: 'processor_config.json', size: 1301, sha256: 'bea20de99600980eaa9022d59bc460ae8ff16e00c9655ff279c56b5390533beb' },
      { name: 'tokenizer.json', size: 1656690, sha256: '7ecfe936390e39869c683e451974eb11d8c2d9057c42e68cd715098884809c05' },
      { name: 'tokenizer_config.json', size: 571, sha256: 'e76647013232039c96f277961522b1043411ad235697b2ae7e4d0a6ad465b728' },
      { name: 'video_preprocessor_config.json', size: 615, sha256: '35e8751e716b66223ad93cac50cce693be954cc36c84ee1b38248e948c5c0a10' },
    ],
  },
  ...reviewModels,
} as const

export const MODEL_KINDS = ['layout', 'table', 'surya', 'ocr', 'embedding', 'support'] as const
export const COMPONENT_KINDS = [...MODEL_KINDS, 'tesseract', 'cuda'] as const
export const OCR_MODELS = ['surya', 'granite_docling_v2_2b'] as const
export type OcrModel = (typeof OCR_MODELS)[number]
export type ModelKind = keyof typeof models

export const OCR_MODEL_LABELS: Record<OcrModel, string> = {
  surya: 'Surya 2',
  granite_docling_v2_2b: 'Granite Docling v2 2B',
}

export function ocrModelKind(model: OcrModel): 'ocr' | 'surya' {
  return model === 'surya' ? 'surya' : 'ocr'
}

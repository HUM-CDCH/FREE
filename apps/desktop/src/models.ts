// Pinned public snapshots. Only these files can be requested by the desktop service.
export const models = {
  layout: {
    repo: 'docling-project/docling-layout-heron-101', revision: '2e4993cf6bb211112084a2f80938f26138008917',
    files: [
      { name: 'config.json', size: 3269, sha256: '8cf34c2562f519819fe83dd3a0e53502c447161dd73c8956ce59323b201b350d' },
      { name: 'model.safetensors', size: 306814140, sha256: 'c11fe1df2087f29c77359834ac34700a5d9a41516b3387a3df0d7c3d52440c4e' },
      { name: 'preprocessor_config.json', size: 444, sha256: 'cd38cd59999e7a95d68e487fbe5132df3d4e5c32a0836add57e6126ba0c4eaf1' },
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
} as const

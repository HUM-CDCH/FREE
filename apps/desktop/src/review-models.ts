// Match the exact CPU checkpoints and tokenizer files used by kei_exp.review_signals.
export const reviewModels = {
  embedding: {
    repo: 'intfloat/multilingual-e5-base', revision: 'd128750597153bb5987e10b1c3493a34e5a4502a',
    files: [
      { name: 'config.json', size: 694, sha256: '9dab198f24c8c0879e481cf7822005d5ecbceedbacb390ffafa594e28d31bac4' },
      { name: 'model.safetensors', size: 1112201288, sha256: 'a18a44fad1d0b46ded15928144138cff1135d5cc8233bdd90be5f18822de09a7' },
      { name: 'sentencepiece.bpe.model', size: 5069051, sha256: 'cfc8146abe2a0488e9e2a0c56de7952f7c11ab059eca145a0a727afce0db2865' },
      { name: 'special_tokens_map.json', size: 280, sha256: '06e405a36dfe4b9604f484f6a1e619af1a7f7d09e34a8555eb0b77b66318067f' },
      { name: 'tokenizer.json', size: 17082660, sha256: '62c24cdc13d4c9952d63718d6c9fa4c287974249e16b7ade6d5a85e7bbb75626' },
      { name: 'tokenizer_config.json', size: 418, sha256: 'efb5c0d09722e5fe59a462cd2a9976ee216d55b037597d997cd3fe833216da15' },
    ],
  },
  support: {
    repo: 'MoritzLaurer/mDeBERTa-v3-base-xnli-multilingual-nli-2mil7', revision: 'b5113eb38ab63efdd7f280f8c144ea8b13f978ce',
    files: [
      { name: 'added_tokens.json', size: 23, sha256: 'fb697283833d25e2c711f1bc37730ecd8b20f4bd5f015db1d84aefe0adc9155a' },
      { name: 'config.json', size: 1093, sha256: 'bc7b85f164a17c1b007d87fb99d3676f4a4d2e6511d2288dd3f5334dc0f34e6b' },
      { name: 'model.safetensors', size: 557652046, sha256: '7c8e29f1115986d032e92b0fbaa0bdef1062a46f658b08705f237c05014a8541' },
      { name: 'special_tokens_map.json', size: 173, sha256: '311de3f4eed9d76a43bf0d71f10e62e086ca65ccce9f15d5da0d2098bf519ecc' },
      { name: 'spm.model', size: 4305025, sha256: '13c8d666d62a7bc4ac8f040aab68e942c861f93303156cc28f5c7e885d86d6e3' },
      { name: 'tokenizer.json', size: 16316151, sha256: 'e23095eb61ba944c7be3a5d3e8ec19e37ce7ced0daa03550bde03e83c21b3f8a' },
      { name: 'tokenizer_config.json', size: 467, sha256: '25e9f84c6b43da7bff43a0aee8eeee2c8a39d246823d8464b9275ef704eab42f' },
    ],
  },
} as const

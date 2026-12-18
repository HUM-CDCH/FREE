import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [tailwindcss()],
  build: { license: { fileName: '.vite/license.json' } },
  resolve: { dedupe: ['react', 'react-dom'] },
})
